import { Router } from 'express';
import { readFile, readdir, stat, writeFile, mkdir, realpath, chmod, rename, unlink } from 'fs/promises';
import { randomUUID } from 'crypto';
import { join, dirname, win32 as winPath } from 'path';
import { existsSync, readdirSync } from 'fs';
import { homedir } from 'os';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { ownEmptyDir } from '../services/launch-gate.js';
import { syncMcpToAgents } from './agents.js';
import { assertPublicBaseURL } from './settings.js';
import { fetch as undiciFetch, ProxyAgent } from 'undici';
import { claudeCommand, winLivePathDirsAsync, resolveClaude, cliSupportsAddJsonStdin } from '../utils/claude-resolver.js';
import { stripShellRuntimeEnv } from '../utils/child-env.js';
import { winCmdSpawnSpec, winCmdLineBudget, WIN_CMD_LINE_MAX, taskkillExePath } from '../utils/win-cmd.js';
import { readRegularFileCapped } from '../utils/read-capped.js';
import { detectUv, detectLocalProxy, probeTcp, isLoopbackProxyHost } from './version-check.js';
import { resolveBundledTool, resolveBundledNpmCliScript } from '../utils/bundled-tools.js';
import {
  findBuiltinMcp,
  applyBuiltinMcpEnvCleanup,
  validateBuiltinMcpInput,
} from '../utils/builtin-mcp-servers.js';
import {
  buildMcpNetworkEnv,
  classifyMcpFailure,
  extractProxySecrets,
  extractProxySecretsFromEnv,
  getEnvCI,
  parseProxyUrlLoose,
} from '../utils/mcp-network-env.js';
import { searchRegistry, browseRegistry } from '../services/mcp-registry.js';
import { assertWritable, isConfigGuardError, sendConfigGuardError } from '../utils/guarded-json.js';
import { parsePluginList, isSafePluginName } from '../utils/plugin-list.js';
import { makeListCache } from '../utils/list-cache.js';
import {
  readMcpTools, readPluginDetails, invalidateCatalog, CatalogError, toggleMcpInWorkspace, readWorkspaceMcpState,
  PROBE_SETTINGS, cliConfigDir,
} from '../services/native-catalog.js';
import { cleanText, parseMcpServerMessage } from '../services/native-catalog-parse.js';
import { decideMcpjson, ApprovalError, isMcpjsonNotApproved, notApprovedBody, mcpjsonStatus } from '../services/mcpjson-approval.js'; // r249b
import { isSessionIdShape } from '../services/session-reader.js';
import {
  PluginGitUrlError, isStrictPluginIdentifier, isStrictlyInsideDir,
  normalizePluginGitUrl, assertSafePluginGitUrl,
  stripPluginAnsi, sanitizePluginErrorText, sanitizePluginPublicValue,
} from '../utils/plugin-git-url.js';
export { stripPluginAnsi, sanitizePluginErrorText, sanitizePluginPublicValue };
import {
  setPluginCacheInvalidator, reloadLiveSessionsPlugins, notifyPluginsChanged, emptyPluginReloadSummary,
} from '../services/plugin-reload.js';
import { isTunnelRestrictedRead, hasAnyQueryParam } from '../services/local-only-gate.js';
import { redactMcpPayloadForTunnel } from '../utils/diagnostic-bundle.js';
import { broadcastLocalOnly } from '../broadcast.js';
import { createMemorySwr } from '../utils/memory-swr.js';
import { readPublicDiskCache, writePublicDiskCache } from '../utils/public-disk-cache.js';
import { registerShutdownTask } from '../utils/shutdown.js';

const execFileP = promisify(execFile);

const STDIO_STDERR_CAP_BYTES = 64 * 1024;
const STDIO_STDOUT_CAP_BYTES = 1024 * 1024;
const CTRL_NL_NUL_RE = /[\r\n\0]/;
const WIN_CMD_DANGEROUS_CHAR_RE = /[&|<>^%"!\r\n\0]/;
const WIN_DRIVE_ABS_PATH_RE = /^[A-Za-z]:[\\/]/;
const OLD_BUNDLED_NODE_RE = /[\\/](?:bundled-runtime|runtime)[\\/]bin[\\/]node\.exe$/i;
const OLD_BUNDLED_NPM_CLI_RE = /[\\/]node_modules[\\/]npm[\\/]bin[\\/](npx|npm)-cli\.js$/i;
const OLD_BUNDLED_UV_RE = /[\\/](?:bundled-runtime|runtime)[\\/]bin[\\/](uvx|uv)\.exe$/i;

function resolveGlobalClaudeJsonPath() {
  const cfg = cliConfigDir(process.env, homedir());
  return cfg.unsafe ? join(homedir(), '.claude.json') : cfg.globalConfigFile;
}

// 读 ~/.claude.json(或 CLAUDE_CONFIG_DIR/.claude.json) 里某个 MCP 的原始配置(含 env 值,用于 spawn 探测)。
async function readRawMcpConfig(name) {
  try {
    const j = JSON.parse(await readFile(resolveGlobalClaudeJsonPath(), 'utf-8'));
    return j.mcpServers?.[name] || null;
  } catch { return null; }
}

/**
 * r360: 跨平台异步进程树清理（POSIX 杀进程组 SIGTERM + .unref() 延迟 SIGKILL；Windows 异步 taskkill，零同步阻塞）。
 */
function killChildTreeAsync(child, isWin = process.platform === 'win32') {
  if (!child || child.pid == null) return;
  const pid = child.pid;
  try {
    if (isWin) {
      const killer = spawn(taskkillExePath(process.env), ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => { try { child.kill('SIGKILL'); } catch {} });
      return;
    }
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try { child.kill('SIGTERM'); } catch {}
    }
    const forceTimer = setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL'); } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, 500);
    forceTimer.unref();
  } catch {
    try { child.kill('SIGKILL'); } catch {}
  }
}

function appendCappedUtf8(chunksState, chunk, capBytes = STDIO_STDERR_CAP_BYTES) {
  if (chunksState.bytes >= capBytes) return;
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
  const remain = capBytes - chunksState.bytes;
  if (buf.length <= remain) {
    chunksState.chunks.push(buf);
    chunksState.bytes += buf.length;
  } else {
    chunksState.chunks.push(buf.subarray(0, remain));
    chunksState.bytes += remain;
  }
}

/**
 * r360: Windows cmd.exe 回退路径（双无回退或显式 .cmd/.bat）统一参数安全门禁，
 * 在落盘 normalizeWinStdioCommand 与执行 spawnMcpCommand 两处共用，拒绝危险元字符与超长命令行。
 */
export function assertSafeWinCmdArgs(command, args = [], { platform = process.platform } = {}) {
  if (platform !== 'win32') return;
  const cmdStr = String(command ?? '');
  const list = Array.isArray(args) ? args.map(String) : [];
  if (!cmdStr || WIN_CMD_DANGEROUS_CHAR_RE.test(cmdStr)) {
    throw badRequestError('Windows cmd.exe 回退模式下命令包含不安全字符（禁止 & | < > ^ % " ! 或换行/空字节）');
  }
  for (const arg of list) {
    if (WIN_CMD_DANGEROUS_CHAR_RE.test(arg)) {
      throw badRequestError('Windows cmd.exe 回退模式下参数包含不安全字符（禁止 & | < > ^ % " ! 或换行/空字节）');
    }
  }
  const budget = winCmdLineBudget(/\.(cmd|bat)$/i.test(cmdStr) ? cmdStr : `${cmdStr}.cmd`, list, { platform: 'win32' });
  if (budget.newline) {
    throw badRequestError('Windows cmd.exe 回退模式下参数禁止包含换行符');
  }
  if (budget.over || budget.length > WIN_CMD_LINE_MAX) {
    throw badRequestError(`Windows cmd.exe 命令行长度超出 ${WIN_CMD_LINE_MAX} 字符上限`);
  }
}

/**
 * r360: Windows 原生命令解析内核（落盘 normalizeWinStdioCommand 与运行期 spawnMcpCommand 共用）：
 * - npx/npm（含已失效旧随包 node.exe + {npx,npm}-cli.js）优先原生 node.exe + cli.js（viaCmd: false）；
 *   旧随包封装显式 restArgs = args.slice(1) 剥离旧 cli.js 防重复；双无回退重置 file 为逻辑工具名走 viaCmd: true；
 * - uvx/uv（含已失效旧随包 uvx.exe/uv.exe）优先随包原生 exe，次选 detectUv 同目录 exe（viaCmd: false，保住 mcp<2）；
 * - 显式 .cmd/.bat 标记 viaCmd: true。
 */
export async function resolveWinNativeCommand(command, args = [], {
  platform = process.platform,
  env = process.env,
  existsSync: exists = existsSync,
  resolveBundledToolFn = resolveBundledTool,
  resolveBundledNpmCliScriptFn = resolveBundledNpmCliScript,
  detectUvFn = detectUv,
  findSystemNodeExeFn = null,
  whereFn = null,
} = {}) {
  const cmd = String(command || '').trim();
  const rawArgs = Array.isArray(args) ? args.map(String) : [];
  if (platform !== 'win32' || !cmd) {
    return { file: cmd, prefixArgs: [], args: rawArgs, viaCmd: false, source: 'direct', rewritten: false };
  }

  const runWhere = whereFn || (async (binName) => {
    const { stdout } = await execFileP('where', [binName], { timeout: 5000, env, windowsHide: true });
    return String(stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  });

  // 1. 识别裸 npx/npm（含 .cmd）或已失效的旧随包/旧安装绝对路径 node.exe + {npx,npm}-cli.js
  let npmTool = null;
  let npmRestArgs = rawArgs;
  const bareNpmMatch = cmd.match(/^(npx|npm)(?:\.cmd)?$/i);
  if (bareNpmMatch) {
    npmTool = bareNpmMatch[1].toLowerCase();
  } else if (
    WIN_DRIVE_ABS_PATH_RE.test(cmd)
    && (OLD_BUNDLED_NODE_RE.test(cmd) || /[\\/]node\.exe$/i.test(cmd))
    && rawArgs.length > 0
    && WIN_DRIVE_ABS_PATH_RE.test(rawArgs[0])
    && OLD_BUNDLED_NPM_CLI_RE.test(rawArgs[0])
    && (!exists(cmd) || !exists(rawArgs[0]))
  ) {
    npmTool = rawArgs[0].match(OLD_BUNDLED_NPM_CLI_RE)[1].toLowerCase();
    npmRestArgs = rawArgs.slice(1);
  }
  if (npmTool) {
    const bundled = resolveBundledNpmCliScriptFn(npmTool, { platform: 'win32', env });
    if (bundled?.nodePath && bundled?.cliScript) {
      return {
        file: bundled.nodePath,
        prefixArgs: [bundled.cliScript],
        args: npmRestArgs,
        viaCmd: false,
        source: 'bundled',
        rewritten: true,
      };
    }
    let sysNodeExe = null;
    if (typeof findSystemNodeExeFn === 'function') {
      sysNodeExe = await Promise.resolve(findSystemNodeExeFn()).catch(() => null);
    } else {
      try {
        const hits = await runWhere('node');
        sysNodeExe = hits.find((h) => /\.exe$/i.test(h) && exists(h)) || hits.find((h) => exists(h)) || null;
      } catch {
        const cand = resolveWinCommand('node', { env, existsSync: exists, platform: 'win32' });
        sysNodeExe = cand && !cand.viaCmd ? cand.file : null;
      }
    }
    if (sysNodeExe) {
      const sysCliJs = winPath.join(winPath.dirname(sysNodeExe), 'node_modules', 'npm', 'bin', `${npmTool}-cli.js`);
      if (exists(sysCliJs)) {
        return {
          file: sysNodeExe,
          prefixArgs: [sysCliJs],
          args: npmRestArgs,
          viaCmd: false,
          source: 'system-node',
          rewritten: true,
        };
      }
    }
    // 双无回退：显式重置 file 为逻辑工具名，绝不把已失效旧 node.exe 带入 cmd.exe
    return {
      file: npmTool,
      prefixArgs: [],
      args: npmRestArgs,
      viaCmd: true,
      source: 'fallback-cmd',
      rewritten: true,
    };
  }

  // 2. 识别裸 uvx/uv（含 .exe）或已失效的旧随包绝对路径 uvx.exe/uv.exe
  let uvTool = null;
  let uvWasStaleBundled = false;
  const bareUvMatch = cmd.match(/^(uvx|uv)(?:\.exe)?$/i);
  if (bareUvMatch) {
    uvTool = bareUvMatch[1].toLowerCase();
  } else if (WIN_DRIVE_ABS_PATH_RE.test(cmd) && OLD_BUNDLED_UV_RE.test(cmd) && !exists(cmd)) {
    uvTool = cmd.match(OLD_BUNDLED_UV_RE)[1].toLowerCase();
    uvWasStaleBundled = true;
  }
  if (uvTool) {
    const bundled = resolveBundledToolFn(uvTool, { platform: 'win32', env });
    if (bundled?.path) {
      return {
        file: bundled.path,
        prefixArgs: [],
        args: rawArgs,
        viaCmd: false,
        source: 'bundled',
        rewritten: true,
      };
    }
    try {
      const hit = await detectUvFn();
      if (hit?.installed && hit.path) {
        let uvCandidates = [];
        if (/[\\/]/.test(hit.path)) {
          uvCandidates = [hit.path];
        } else {
          const rawHits = await runWhere('uv');
          const list = Array.isArray(rawHits) ? rawHits.map((s) => String(s || '').trim()).filter(Boolean) : [];
          // W-A12: 按 .exe 优先排序（.exe 在前、其余在后，大小写不敏感去重），防止无扩展名 shim 遮蔽同目录真 uvx.exe
          const exeHits = list.filter((h) => /\.exe$/i.test(h));
          const otherHits = list.filter((h) => !/\.exe$/i.test(h));
          const seen = new Set();
          for (const h of [...exeHits, ...otherHits]) {
            const key = h.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            uvCandidates.push(h);
          }
        }
        const checkedDirs = new Set();
        for (const uvPath of uvCandidates) {
          if (!/[\\/]/.test(uvPath)) continue;
          const dir = winPath.dirname(uvPath);
          const dirKey = dir.toLowerCase();
          if (checkedDirs.has(dirKey)) continue;
          checkedDirs.add(dirKey);
          const candidate = winPath.join(dir, `${uvTool}.exe`);
          if (exists(candidate)) {
            return {
              file: candidate,
              prefixArgs: [],
              args: rawArgs,
              viaCmd: false,
              source: 'system-uv',
              rewritten: true,
            };
          }
        }
      }
    } catch {}
    return {
      file: uvWasStaleBundled ? uvTool : cmd,
      prefixArgs: [],
      args: rawArgs,
      viaCmd: false,
      source: uvWasStaleBundled ? 'fallback-direct' : 'direct',
      rewritten: uvWasStaleBundled,
    };
  }

  // 3. 识别裸 node（非旧 npx-cli.js 封装）或失效旧随包绝对路径 node.exe
  if (/^node(?:\.exe)?$/i.test(cmd) || (WIN_DRIVE_ABS_PATH_RE.test(cmd) && OLD_BUNDLED_NODE_RE.test(cmd) && !exists(cmd))) {
    const bundledNode = resolveBundledToolFn('node', { platform: 'win32', env });
    if (bundledNode?.path) {
      return {
        file: bundledNode.path,
        prefixArgs: [],
        args: rawArgs,
        viaCmd: false,
        source: 'bundled',
        rewritten: true,
      };
    }
  }

  // 4. 显式 .cmd/.bat 路径
  if (/\.(cmd|bat)$/i.test(cmd)) {
    return { file: cmd, prefixArgs: [], args: rawArgs, viaCmd: true, source: 'explicit-cmd', rewritten: false };
  }

  return { file: cmd, prefixArgs: [], args: rawArgs, viaCmd: false, source: 'direct', rewritten: false };
}

export async function normalizeWinStdioCommand(command, args = [], opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') {
    return { command, args: Array.isArray(args) ? args.map(String) : [], viaCmd: false, source: 'direct' };
  }
  const hit = await resolveWinNativeCommand(command, args, { ...opts, platform: 'win32' });
  const finalArgs = [...hit.prefixArgs, ...hit.args];
  let viaCmd = hit.viaCmd;
  if (hit.source === 'direct' && !viaCmd && hit.file && !/[\\/]/.test(hit.file)) {
    const resolveWinFn = opts.resolveMcpCommandWinFn || resolveMcpCommandWin;
    const directHit = await resolveWinFn(hit.file, opts.env || process.env);
    if (directHit?.viaCmd) viaCmd = true;
  }
  if (viaCmd) {
    assertSafeWinCmdArgs(hit.file, finalArgs, { platform: 'win32' });
  }
  return { command: hit.file, args: finalArgs, viaCmd, source: hit.source };
}

// MCP command 来自用户配置,shell:true 会让每个 arg 过 cmd 元字符解释 = 命令注入面。
// r360: Windows 优先走 resolveWinNativeCommand 原生 PE（node.exe + npx-cli.js / uvx.exe，零 cmd.exe），
// 仅双无回退或显式 .cmd/.bat 时先过 assertSafeWinCmdArgs 再经 winCmdSpawnSpec；全路径 windowsHide: true。
export async function spawnMcpCommand(command, args, opts, _deps = null) {
  const platform = _deps?.platform || process.platform;
  const spawnFn = _deps?.spawnFn || spawn;
  const resolveNativeFn = _deps?.resolveWinNativeCommandFn || resolveWinNativeCommand;
  const resolveCmdWinFn = _deps?.resolveMcpCommandWinFn || resolveMcpCommandWin;
  const spawnOpts = { ...(opts || {}), windowsHide: true };
  if (platform !== 'win32') return spawnFn(command, args, spawnOpts);
  const nativeHit = await resolveNativeFn(command, args, { platform: 'win32', env: spawnOpts.env || process.env });
  let hit = null;
  if (nativeHit.source !== 'direct') {
    hit = nativeHit;
    args = [...nativeHit.prefixArgs, ...nativeHit.args];
  } else {
    hit = await resolveCmdWinFn(command, spawnOpts.env);
  }
  // 解析不出就原样交给 spawn:子进程 env 可能自带更全的 PATH(cfg.env 覆盖),
  // 不能因为本进程找不到就先行拒绝。真失败时 ENOENT 由调用方翻成 missingCommandHint。
  const resolved = hit?.file || command;
  const viaCmd = hit ? hit.viaCmd : /\.(cmd|bat)$/i.test(resolved);
  if (viaCmd) {
    assertSafeWinCmdArgs(resolved, args, { platform: 'win32' });
    opts = spawnOpts;
    const s = winCmdSpawnSpec(resolved, args, opts);
    return spawnFn(s.file, s.args, s.opts);
  }
  return spawnFn(resolved, args, spawnOpts);
}

// r110:winCmdSpawnSpec 搬到 server/utils/win-cmd.js —— claude 自己那条路(claude.cmd)也要用
// 同一套引号规则,而 utils 不能反向 import routes。这里继续 re-export 同名函数,调用方与既有
// 锁定测试的导入口径不变。语义见 win-cmd.js 顶部注释。
export { winCmdSpawnSpec };

/**
 * 进程内 TTL 缓存工厂(纯函数,now 可注入以测过期)。`null` 是合法可缓存值 ——
 * "这个命令确实找不到"正是最贵的那条路径(where 5s + PowerShell 1-3s + 候选扫描),
 * 必须缓存。未命中/已过期一律返回 undefined,与"缓存过的 null"区分开。
 */
export function makeTtlCache(ttlMs, now = Date.now) {
  const store = new Map();
  return {
    get(key) {
      const e = store.get(key);
      if (!e) return undefined;
      if (now() - e.at >= ttlMs) { store.delete(key); return undefined; }
      return e.value;
    },
    set(key, value) { store.set(key, { at: now(), value }); },
    clear() { store.clear(); },
  };
}

/**
 * 超时兜底:ms 内 promise 完成就给原值(falsy 值也照给),超时或 reject 给 fallback。
 * 永不 reject。promise 先完成时**清掉定时器** —— 否则一个 1.5s 的悬挂 timer 会把
 * 进程的事件循环拖住,单测里表现为子进程退不出。非 Promise 入参原样返回。
 */
export function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve(fallback); } }, ms);
    Promise.resolve(promise).then(done, () => done(fallback));
  });
}

// r106:GUI 后端进程的 PATH 是**启动时快照**,uv 装在 %USERPROFILE%\.local\bin(pipx/scoop/
// Python Scripts 同理)常不在其中 → `where uvx` 落空 → 原样 spawn('uvx') 报 ENOENT
// ("The system cannot find the file specified")。where 落空时再按已知安装目录探测。
// where 优先(那是 CLI 自己起 MCP 时的同源解析),候选只作兜底。
// 返回 { file, viaCmd, viaCandidates } 或 null(解析不出);viaCandidates=true 表示"只有候选
// 目录找得到" —— CLI 自己起这个 MCP 时同样会找不到,添加/编辑端点据此提示用户改填绝对路径。
// r108-必修2:结果 30s 进程内缓存。落空那条路最贵(where 5s + PowerShell 取 live PATH 1-3s
// + 候选目录扫描),而 listToolsFromCfg / probeStdioStderr / absCommandHint 会对每个 MCP
// server 各调一次 —— 面板刷新一次就是 N 倍。key 计入 PATH:cfg.env 覆盖了 PATH 的 server
// 解析结果可能不同,不能与默认 env 共用一条缓存。
const _winCmdCache = makeTtlCache(30_000);

async function resolveMcpCommandWin(command, env = process.env) {
  if (process.platform !== 'win32' || !command || /[\\/*?:\r\n\0]/.test(command)) return null;
  if (/^(uv|uvx)$/i.test(command)) {
    const bundled = resolveBundledTool(command.toLowerCase(), { env });
    if (bundled) return { file: bundled.path, viaCmd: false, viaCandidates: false, source: 'bundled' };
  }
  const key = `${command}\0${String(getEnvCI(env, 'PATH') || '')}`;
  const cached = _winCmdCache.get(key);
  if (cached !== undefined) return cached; // null 是合法缓存值("确实找不到"),与未缓存区分
  let out = null;
  try {
    const { stdout } = await execFileP('where', [command], { timeout: 5000, env, windowsHide: true });
    const hits = String(stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    // 裸名可能同时命中无扩展名 shim 与 .cmd/.exe:优先可直接执行的扩展名。
    const hit = hits.find((h) => /\.(exe|cmd|bat)$/i.test(h)) || hits[0] || '';
    if (hit) out = { file: hit, viaCmd: /\.(cmd|bat)$/i.test(hit), viaCandidates: false };
  } catch { /* where 失败(不在 PATH):落到候选目录 */ }
  if (!out) {
    const cand = resolveWinCommand(command, { env, liveDirs: await winLivePathDirsAsync() });
    out = cand ? { ...cand, viaCandidates: true } : null;
  }
  _winCmdCache.set(key, out);
  return out;
}

/**
 * 裸命令名 → Windows 上的真实可执行文件(纯函数:env/existsSync/readdirSync/liveDirs 全可
 * 注入,便于在 mac 上模拟 Windows 布局单测)。命中返回 { file, viaCmd },找不到返回 null。
 * viaCmd=true(.cmd/.bat)时调用方必须包 cmd.exe /c —— Node 拒绝直跑批处理。
 * 候选顺序:注册表实时 PATH(liveDirs,治"装了但当前进程 PATH 是旧快照")→ uv/pipx 的
 * ~\.local\bin → cargo → npm 全局 → Python Scripts(版本号目录要枚举)→ scoop shims。
 * 目录顺序优先于扩展名:先按目录排,同一目录内 .exe > .cmd > .bat。
 * 入参一律容错(liveDirs 非数组/含非字符串、env 缺键、readdirSync 抛错)——这些值来自
 * 注册表/环境,不是可信输入,不能因为脏数据让整条 MCP 启动链路抛异常。
 * r108-必修2:enumerate 默认按平台关掉(真 Windows 上 NTFS 大小写不敏感,existsSync 已够)。
 */
export function resolveWinCommand(command, {
  env = process.env,
  existsSync: exists = existsSync,
  readdirSync: readdir = readdirSync,
  liveDirs = [],
  // 枚举兜底开关。真 Windows 默认关:注册表 PATH 有 20-40 个目录(必含 System32 约 5000 项),
  // 逐个同步 readdirSync 是 0.3-2s 阻塞;PATH 里有断掉的映射网络盘/UNC 时更会阻塞到 SMB
  // 超时(几十秒)后端全无响应。NTFS 不区分大小写,existsSync('uvx.exe') 对 UVX.EXE 同样 true,
  // 枚举在真机上本就多余 —— 只在 mac 上用注入 fs 模拟"盘上是大写"时才需要它。
  enumerate = process.platform !== 'win32',
  // 注入 platform 时按该平台的规则拼路径(与 claude-resolver 的 resolveSdkClaudeFrom 同款):
  // mac 上 posix 的 path.join 会把 `C:\dirA` + `foo.exe` 拼成 `C:\dirA/foo.exe` 这种混合
  // 分隔符,模拟出来的 Windows 布局根本对不上。真 Windows 上 join 本就是 win32 版,生产无变化。
  platform = process.platform,
} = {}) {
  const pj = platform === 'win32' ? winPath.join : join;
  const name = String(command || '').trim();
  if (!name || /[\\/]/.test(name)) return null;
  const e = env || {};
  const home = e.USERPROFILE || e.HOME || '';
  const appData = e.APPDATA || (home ? pj(home, 'AppData', 'Roaming') : '');
  const localApp = e.LOCALAPPDATA || (home ? pj(home, 'AppData', 'Local') : '');
  // Python 装在 Python3XX 这种版本号目录里,只能枚举父目录(没有 glob)。
  const listDir = (d) => { try { const r = readdir(d); return Array.isArray(r) ? r.map(String) : []; } catch { return []; } };
  const pyScripts = (base) => (base ? listDir(base).filter((d) => /^Python3/i.test(d)).map((d) => pj(base, d, 'Scripts')) : []);
  const dirs = [
    ...(Array.isArray(liveDirs) ? liveDirs : []).filter((d) => typeof d === 'string' && d),
    home && pj(home, '.local', 'bin'),      // uv / pipx / 官方原生安装器
    home && pj(home, '.cargo', 'bin'),
    appData && pj(appData, 'npm'),          // npm 全局(npx 等)
    ...pyScripts(localApp && pj(localApp, 'Programs', 'Python')),
    ...pyScripts(appData && pj(appData, 'Python')),
    home && pj(home, 'scoop', 'shims'),
  ].filter(Boolean);
  const exts = /\.(exe|cmd|bat)$/i.test(name) ? [''] : ['.exe', '.cmd', '.bat'];
  const hit = (p) => ({ file: p, viaCmd: /\.(cmd|bat)$/i.test(p) });
  for (const d of dirs) {
    // 先按扩展名优先级做存在性判断(便宜、不列目录)。
    for (const ext of exts) {
      try { if (exists(pj(d, name + ext))) return hit(pj(d, name + ext)); } catch {}
    }
    if (!enumerate) continue;
    // 兜底枚举:盘上可能是 UVX.EXE 这种大小写而 exists 又区分大小写(注入的 fs / 大小写敏感
    // 文件系统),按真名匹配才能返回可直接 spawn 的真实路径。
    const entries = listDir(d);
    for (const ext of exts) {
      const want = (name + ext).toLowerCase();
      const found = entries.find((n) => n.toLowerCase() === want);
      if (found) return hit(pj(d, found));
    }
  }
  return null;
}

// 命令确实找不到时给用户的人话(替代裸 ENOENT / "The system cannot find the file specified")。
// export 仅为可单测。
export function missingCommandHint(name, platform = process.platform) {
  // r108-建6:用户已经填了路径(带 / 或 \)还劝他"填写绝对路径"是答非所问 —— 那条路径
  // 本身不存在或不可执行,这才是他要看到的信息。
  if (/[\\/]/.test(String(name ?? ''))) return `找不到 ${name}:该路径不存在或不可执行`;
  const example = platform === 'win32' ? 'C:\\Users\\<你>\\.local\\bin\\uvx.exe' : '/opt/homebrew/bin/uvx';
  return `找不到命令 ${name}:请确认已安装该工具且其目录在 PATH 中,或在命令框填写绝对路径(如 ${example})`;
}

// 添加/编辑 MCP 时的提示:命令是裸名且只有候选目录找得到 → claude 自己起它时同样可能
// 找不到。只提示,不自动改写配置(Windows 自动改写见 resolveWinNativeCommand / normalizeWinStdioCommand)。
async function absCommandHint(commandLine) {
  if (process.platform !== 'win32') return '';
  const { command } = parseCommandLine(commandLine);
  if (!command) return '';
  // r108-必修2:这条挂在 POST/PUT 的响应路径上(添加/编辑 MCP 的"保存"按钮),而解析最坏
  // 要串行叠 where(≤5s)+ 首次 PowerShell 取 live PATH(1-3s)。1.5s 拿不到就不给 hint ——
  // hint 只是锦上添花,不值得让保存按钮转好几秒。
  const hit = await withTimeout(resolveMcpCommandWin(command), 1500, '');
  if (!hit?.viaCandidates) return '';
  return `命令 ${command} 不在 GUI 启动时的 PATH 快照里(已在 ${hit.file} 找到)。`
    + 'claude 自己启动该 MCP 时可能同样找不到它,建议把命令改成该绝对路径。';
}

// 直接 spawn stdio MCP 的命令抓早期 stderr —— `claude mcp get` 只报 "Failed to connect",
// 不吐子进程真因(命令未找到 / 包无可执行入口 / 缺依赖 / realpath 缺失等)。最多等 timeoutMs:
// stdio MCP 正常启动会静默等 stdin(无 stderr、不退出)→ 视为无早期错误;快速退出 + stderr = 真错误。
async function probeStdioStderr(cfg, timeoutMs = 6000, childEnv = null) {
  if (!cfg || !cfg.command) return '';
  const isWin = process.platform === 'win32';
  const env = childEnv
    ? stripShellRuntimeEnv(childEnv)
    : { ...stripShellRuntimeEnv(process.env), ...(cfg.env || {}) };
  // 先解析命令(spawnMcpCommand 是 async),再进 Promise 包事件流。
  const spawnIt = await spawnMcpCommand(cfg.command, Array.isArray(cfg.args) ? cfg.args : [], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
    // 非 Win:独立进程组,便于负 pid 杀掉命令 fork 出的真实 server 子进程,不留孤儿。
    detached: !isWin,
  }).catch((e) => e);
  if (spawnIt instanceof Error) return `spawn 失败: ${spawnIt.message}`;
  const child = spawnIt;
  return new Promise((resolve) => {
    const errBuf = { chunks: [], bytes: 0 };
    let done = false, timer;
    const finish = (suffix = '') => {
      if (done) return; done = true;
      clearTimeout(timer);
      killChildTreeAsync(child, isWin);
      const stderr = Buffer.concat(errBuf.chunks).toString('utf8');
      resolve((stderr.trim() + suffix).trim().slice(0, 1200));
    };
    child.stderr?.on('data', (d) => appendCappedUtf8(errBuf, d, STDIO_STDERR_CAP_BYTES));
    child.on('error', (e) => finish(e.code === 'ENOENT'
      ? `\n${missingCommandHint(cfg.command)}`
      : `\n${e.message}`));
    child.on('close', (code) => finish(code ? `\n(子进程退出码 ${code})` : ''));
    timer = setTimeout(() => finish(), timeoutMs);
  });
}

// r229:个人设置(~/.claude/settings.json)里有钩子或会执行外部命令的键时,给 mcp 子命令加前置 --settings,
// 在命令行层禁用个人设置里的钩子(SessionEnd 等)与四个外部命令键,内容与 native-catalog.js 探测同源。
// --settings 传自有目录里的文件路径而非内联 JSON:Windows 经 cmd.exe 起 claude.cmd 时内联 JSON 的双引号会被打碎
// (见 chat.js jsonArgsToTempFiles 注释),传路径各平台走同一条路;--settings 必须放在子命令之前。
// 个人设置里没有这些键时原样返回 args,不改变无关调用的 argv。
const PROBE_HELPER_KEYS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'otelHeadersHelper'];
async function withProbeSettings(args) {
  let need = false;
  const cfg = cliConfigDir(process.env, homedir());
  if (cfg.unsafe) {
    need = true; // CLAUDE_CONFIG_DIR 为非空相对路径:配置目录不确定,保守防护
  } else {
    let raw;
    try { raw = await readFile(cfg.settingsFile, 'utf-8'); }
    catch (e) { need = e?.code !== 'ENOENT'; } // 不存在:无需防护;其它读错:保守视为需要
    if (raw !== undefined) {
      let s;
      try { s = JSON.parse(raw); } catch { need = true; } // 解析失败:保守视为需要
      if (s && typeof s === 'object' && !Array.isArray(s)) {
        const h = s.hooks;
        if (h && typeof h === 'object' && (Array.isArray(h) ? h.length > 0 : Object.keys(h).length > 0)) need = true;
        if (PROBE_HELPER_KEYS.some((k) => typeof s[k] === 'string' && s[k].length > 0)) need = true;
      }
    }
  }
  if (!need) return args;
  const text = JSON.stringify(PROBE_SETTINGS);
  // 写文件或改名失败:非 Windows 退回内联;Windows 经 cmd.exe 时内联 JSON 的双引号会被打碎,退回原始 args 保证子命令仍能起
  const fallback = () => (process.platform === 'win32' ? args : ['--settings', text, ...args]);
  try {
    const file = join(ownEmptyDir(), 'probe-settings.json');
    let same = false;
    try { same = (await readFile(file, 'utf-8')) === text; } catch { /* 不存在或读不了:重写 */ }
    if (!same) {
      // 唯一临时文件 + rename:并发不会读到半截,同进程并发也不撞名
      const tmp = `${file}.${process.pid}-${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, text, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
        await chmod(tmp, 0o600).catch(() => {});
        await rename(tmp, file);
      } catch (e) {
        if (e?.code !== 'EEXIST') await unlink(tmp).catch(() => {}); // EEXIST:那份文件不是这次建的不删
        // Windows 并发首次创建可能共享冲突:重读目标文件已是本文内容就视为成功
        let ok = false;
        try { ok = (await readFile(file, 'utf-8')) === text; } catch { /* 真失败 */ }
        if (!ok) return fallback();
      }
    } else {
      await chmod(file, 0o600).catch(() => {});
    }
    let shown = file;
    try { shown = await realpath(file); } catch { /* 用原路径 */ }
    return ['--settings', shown, ...args];
  } catch {
    return fallback();
  }
}

// r313:将凭据值(env 值 / headers 值,过滤长度 < 4 的短串防误伤常规词,按长度降序)替换为 [REDACTED]。
export function redactSecretValues(text, secretValues = []) {
  let out = String(text ?? '');
  if (!out || !Array.isArray(secretValues) || secretValues.length === 0) return out;
  const uniq = new Set();
  const addVariants = (candidate) => {
    if (typeof candidate !== 'string' || candidate.length < 4) return;
    uniq.add(candidate);
    const jsonEscaped = JSON.stringify(candidate).slice(1, -1);
    if (jsonEscaped.length >= 4) uniq.add(jsonEscaped);
  };
  for (const raw of secretValues) {
    if (typeof raw !== 'string') continue;
    addVariants(raw);
    const trimmed = raw.trim();
    addVariants(trimmed);
    const authMatch = /^(?:Bearer|Basic)\s+(\S{4,})$/i.exec(trimmed);
    if (authMatch) addVariants(authMatch[1]);
  }
  const sorted = [...uniq].sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

function collectMcpSecrets({ env, headers, raw } = {}) {
  const out = [];
  const pushVals = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const v of Object.values(obj)) {
      if (typeof v === 'string' && v.length >= 4) out.push(v);
    }
  };
  pushVals(env);
  pushVals(headers);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    pushVals(raw.env);
    pushVals(raw.headers);
  }
  return out;
}

// r313:构造对上层安全抛出的 CLI 错误 —— 屏蔽 err.cmd 与含完整 args 的默认 "Command failed: ..." 文案,
// 剥离 stderr 中可能回显的完整命令行参数串,并对 stderr/message 执行已知凭据值 [REDACTED] 脱敏。
function sanitizeMcpCliError(err, redactSecrets = [], fallback = '命令执行失败', args = []) {
  const rawStderr = err?.stderr ? String(err.stderr).trim() : '';
  let msg = rawStderr;
  if (!msg) {
    const rawMsg = String(err?.message || '').trim();
    if (/^Command failed:/i.test(rawMsg)) {
      const rest = rawMsg.split(/\r?\n/).slice(1).join('\n').trim();
      msg = rest || fallback;
    } else {
      msg = rawMsg || fallback;
    }
  }
  let safeMsg = redactSecretValues(msg, redactSecrets);
  if (Array.isArray(args) && args.length >= 2) {
    const rawJoined = args.join(' ');
    const redactedJoined = redactSecretValues(rawJoined, redactSecrets);
    for (const needle of [rawJoined, redactedJoined]) {
      if (needle && safeMsg.includes(needle)) {
        safeMsg = safeMsg.split(needle).join('[REDACTED]');
      }
    }
  }
  safeMsg = safeMsg.trim() || fallback;
  const out = new Error(safeMsg);
  if (err?.killed) out.killed = true;
  if (err?.code !== undefined) out.code = err.code;
  if (err?.signal !== undefined) out.signal = err.signal;
  out.stderr = safeMsg;
  return out;
}

// All `claude ...` invocations go through execFile with an args array — no shell, no injection.
// Async (not execFileSync) so a slow CLI cold start doesn't freeze the whole event loop —
// and with it every other client's live SSE stream — for up to `timeout` ms.
// env:完整子进程环境副本。插件路径用它剔除死代理而不修改父进程 process.env;
// 其余调用仍可用 extraEnv 做增量合并。
async function runClaude(args, {
  timeout = 10000,
  extraEnv = null,
  env = null,
  killTreeOnTimeout = false,
  stdin = null,
  redactSecrets = null,
  stripClaudeCode = false,
  returnBoth = false,
  signal = null,
} = {}) {
  if (signal?.aborted) {
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  // 路径解析统一走 claude-resolver(与检测面板/聊天链路同源,PATH 外安装位也可用);
  // Windows 的 .cmd/.bat 不是真正可执行文件,claudeCommand 已包好 cmd.exe /c。
  const { file, args: fullArgs, opts: execOpts } = claudeCommand(await withProbeSettings(args));
  const isWin = process.platform === 'win32';
  const childEnv = stripShellRuntimeEnv(env ? env : { ...process.env, ...(extraEnv || {}) });
  if (stripClaudeCode) delete childEnv.CLAUDECODE;
  // Windows:直接子进程是 cmd.exe,execFile 内建超时只 TerminateProcess 掉 cmd.exe,真正的
  // claude(mcp login 时内含 OAuth 回调 HTTP server)成孤儿占死端口 → 重试登录一直失败。
  // 故 Win 关掉内建超时、自管定时器 taskkill /T 杀整棵树(cmd 存活时杀它会连带 claude)。
  // 非 Win claude 是直接子进程,内建超时直接杀它无孤儿。
  const p = execFileP(file, fullArgs, {
    encoding: 'utf-8',
    cwd: ownEmptyDir(), // r249a:mcp 子命令固定在 CC-GUI 自有空目录起,不在后端当前目录起
    timeout: (isWin || killTreeOnTimeout) ? 0 : timeout,
    env: childEnv,
    maxBuffer: 8 * 1024 * 1024,
    // 插件 CLI 可能再拉起 git/包装器；独立进程组才能在 120 秒边界清掉整棵树。
    detached: killTreeOnTimeout && !isWin,
    // r110:Windows 经 cmd.exe 起 claude.cmd 时,claudeCommand 给的 spawn 选项必须并进来,
    // 否则参数里的 `mcp<2` 会被 cmd 当成 stdin 重定向(paper-search 添加失败的根因)。
    ...execOpts,
    // r318: Windows 装机版执行最长 120s 的插件 CLI 时禁止弹出控制台黑窗。
    windowsHide: true,
  });
  if (stdin != null && p.child?.stdin) {
    p.child.stdin.on('error', () => {});
    p.child.stdin.end(String(stdin), 'utf8');
  }
  const killChildProc = () => {
    const child = p.child;
    if (child?.pid == null) return;
    try {
      if (isWin) {
        const killer = spawn(taskkillExePath(), ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        killer.on('error', () => { try { child.kill('SIGKILL'); } catch {} });
      } else if (killTreeOnTimeout) {
        process.kill(-child.pid, 'SIGKILL');
      } else {
        child.kill('SIGKILL');
      }
    } catch { try { child.kill('SIGKILL'); } catch {} }
  };
  let abortedBySignal = false;
  const onAbort = () => {
    abortedBySignal = true;
    killChildProc();
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  let timedOut = false, timer = null;
  if ((isWin || killTreeOnTimeout) && timeout > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      killChildProc();
    }, timeout);
  }
  try {
    const res = await p;
    return returnBoth ? res : res.stdout;
  } catch (err) {
    if (abortedBySignal) {
      err.name = 'AbortError';
      err.aborted = true;
    }
    if (timedOut) err.killed = true; // 与非 Win execFile 内建超时同语义:login 端点靠 err.killed 判超时
    if (redactSecrets != null) throw sanitizeMcpCliError(err, redactSecrets, '命令执行失败', args);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) {
      try { signal.removeEventListener('abort', onAbort); } catch {}
    }
  }
}

// 允许空格:claude.ai connector 的服务器名带空格(如 "claude.ai Google Drive")。
// r313:禁止前导 '-' (防 CLI 选项注入)、双引号、Windows cmd.exe 元字符(&|<>^%!)与全部 ASCII 控制字符。
const NAME_RE = /^[A-Za-z0-9_.:@/ -]{1,128}$/;
const UNSAFE_NAME_CHAR_RE = /["&|<>^%!\x00-\x1f\x7f]/;
const VALID_MCP_SCOPES = new Set(['user', 'project', 'local']);

function badRequestError(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

export function assertSafeName(name) {
  if (typeof name !== 'string' || !name || !name.trim()) {
    throw badRequestError('invalid MCP server name');
  }
  const trimmed = name.trim();
  if (name === '.' || name === '..' || trimmed === '.' || trimmed === '..' || name.includes('..')) {
    throw badRequestError('invalid MCP server name');
  }
  if (name.startsWith('-') || trimmed.startsWith('-')) {
    throw badRequestError('MCP 服务器名称不能以 - 开头');
  }
  if (UNSAFE_NAME_CHAR_RE.test(name) || !NAME_RE.test(name)) {
    throw badRequestError('invalid MCP server name');
  }
}

const router = Router();

// r229:原生列表接口的错误出口 —— { error, code },状态码由错误码决定(接口第三节);非预期异常按 500。
function sendCatalogError(res, err) {
  if (err?.code === 'WORKSPACE_NOT_TRUSTED' && err.body) return res.status(403).json(err.body); // r249a
  if (err instanceof CatalogError) return res.status(err.status).json({ error: err.message, code: err.code });
  return res.status(500).json({ error: String(err?.message || err), code: 'CLI_FAILED' });
}
const CLAUDE_DIR = join(homedir(), '.claude');
const GUI_DIR = join(CLAUDE_DIR, 'gui');
const DISABLED_FILE = join(GUI_DIR, 'disabled-mcp.json');
const AUTOAPPROVE_FILE = join(GUI_DIR, 'mcp-autoapprove.json'); // ["serverName", ...]
const META_FILE = join(GUI_DIR, 'mcp-meta.json');               // { name: { label } }
const DISABLED_TOOLS_FILE = join(GUI_DIR, 'disabled-mcp-tools.json'); // { serverName: ["tool1", ...] } 用户手动关掉的单个工具

// 读/写"手动禁用的单个 MCP 工具"清单。禁用 = chat.js 把 `mcp__<server>__<tool>` 加进 SDK
// query 的 disallowedTools → 模型【根本看不到】该工具(不是权限拦截)。解决 paper-search 这类
// 一个 server 暴露十几个工具、模型乱选 crossref 的噪音问题。
export async function readDisabledMcpTools() {
  const j = await readJsonFile(DISABLED_TOOLS_FILE, {});
  return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {};
}
async function writeDisabledMcpTools(map) { await writeJsonFile(DISABLED_TOOLS_FILE, map); }

// r360: CLI 2.1.358 在未信任 cwd 下对 stdio MCP 返回 `Status: - Not checked` 时，
// 接管执行直连 MCP JSON-RPC initialize 握手探针（绝不修改 ownEmptyDir 信任状态）。
export async function probeStdioInitialize(cfg, timeoutMs = 15000, childEnv = null, _deps = null) {
  if (!cfg || !cfg.command) {
    return { ok: false, status: 'error', detail: '缺少启动命令', serverMessage: '', stderr: '' };
  }
  const isWin = (_deps?.platform || process.platform) === 'win32';
  const env = childEnv
    ? stripShellRuntimeEnv(childEnv)
    : { ...stripShellRuntimeEnv(process.env), ...(cfg.env || {}) };
  const spawnIt = await spawnMcpCommand(cfg.command, Array.isArray(cfg.args) ? cfg.args : [], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: !isWin,
  }, _deps).catch((e) => e);
  if (spawnIt instanceof Error) {
    return {
      ok: false,
      status: 'error',
      detail: spawnIt.message || '启动失败',
      serverMessage: '',
      stderr: spawnIt.message || '启动失败',
    };
  }
  const child = spawnIt;
  return await new Promise((resolve) => {
    const errBuf = { chunks: [], bytes: 0 };
    let done = false;
    let buf = '';
    let timer;
    const finish = (ok, detail, serverMessage = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killChildTreeAsync(child, isWin);
      const stderr = Buffer.concat(errBuf.chunks).toString('utf8').trim();
      resolve({
        ok,
        status: ok ? 'ok' : 'error',
        detail: detail || (ok ? 'connected' : 'failed'),
        serverMessage,
        stderr,
      });
    };
    child.stdin?.on('error', () => {});
    child.stderr?.on('data', (d) => appendCappedUtf8(errBuf, d, STDIO_STDERR_CAP_BYTES));
    child.on('error', (e) => finish(
      false,
      e.code === 'ENOENT' ? missingCommandHint(cfg.command) : `启动失败: ${e.message}`,
    ));
    child.on('close', (code, signal) => {
      finish(false, code ? `子进程退出码 ${code}` : (signal ? `子进程被信号 ${signal} 终止` : '子进程意外退出'));
    });
    let stdoutBytes = 0;
    child.stdout?.on('data', (d) => {
      if (done) return;
      stdoutBytes += Buffer.isBuffer(d) ? d.length : Buffer.byteLength(String(d), 'utf8');
      if (stdoutBytes > STDIO_STDOUT_CAP_BYTES) {
        finish(false, '标准输出超过 1 MiB 上限');
        return;
      }
      buf += d.toString('utf8');
      if (Buffer.byteLength(buf, 'utf8') > STDIO_STDOUT_CAP_BYTES) {
        finish(false, '标准输出超过 1 MiB 上限');
        return;
      }
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg && msg.id === 1) {
          if (msg.error) {
            const em = typeof msg.error?.message === 'string' ? msg.error.message : JSON.stringify(msg.error);
            finish(false, 'initialize failed', em);
          } else {
            finish(true, 'connected');
          }
          return;
        }
      }
    });
    try {
      child.stdin?.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'cc-gui', version: '1.0.0' },
        },
      }) + '\n');
    } catch {}
    timer = setTimeout(() => finish(false, '握手超时(server 无响应或下载超时)'), Math.max(1000, timeoutMs));
  });
}

// 按草稿配置连 stdio MCP server 走 MCP 协议 tools/list 握手,返回其暴露的工具清单(自己发 newline-delimited JSON-RPC)。
// r229:已配置服务器的工具清单改读命令行原生(GET /mcp/:name/tools → services/native-catalog.js 的 readMcpTools),
// 这里只剩添加表单在**添加前**预览草稿(POST /mcp/preview-tools):对象尚未写进配置,原生没有对应入口。
export async function listToolsFromCfg(cfg, timeoutMs = 15000, childEnv = null) {
  if (!cfg.command) return { transport: cfg.type || 'http', tools: null, note: '仅 stdio 类型支持查看工具清单;HTTP/SSE server 请在其平台侧管理。', stderr: '' };
  const isWin = process.platform === 'win32';
  const env = childEnv
    ? stripShellRuntimeEnv(childEnv)
    : { ...stripShellRuntimeEnv(process.env), ...(cfg.env || {}) };
  // 先解析命令(spawnMcpCommand 是 async:Windows 原生 node.exe/uvx.exe 或安全 cmd.exe,不过 shell)。
  const spawnIt = await spawnMcpCommand(cfg.command, Array.isArray(cfg.args) ? cfg.args : [], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: !isWin,
  }).catch((e) => e);
  if (spawnIt instanceof Error) {
    if (spawnIt.status === 400) throw spawnIt;
    return { transport: 'stdio', tools: null, note: `启动失败: ${spawnIt.message}`, stderr: spawnIt.message };
  }
  const child = spawnIt;
  return await new Promise((resolve) => {
    const errBuf = { chunks: [], bytes: 0 };
    let done = false, buf = '', stdoutBytes = 0, timer; // timer 提前声明:finish 里 clearTimeout(timer) 在
    // 同步失败路径会先于末尾赋值执行,用 const 声明会 TDZ ReferenceError 污染错误文案。
    const finish = (tools, note = '') => {
      if (done) return; done = true;
      clearTimeout(timer);
      killChildTreeAsync(child, isWin);
      const stderr = Buffer.concat(errBuf.chunks).toString('utf8').trim();
      resolve({ transport: 'stdio', tools, note: note || (tools === null && stderr ? stderr.slice(0, 1200) : ''), stderr });
    };
    child.stdin?.on('error', () => {});
    child.stderr?.on('data', (d) => appendCappedUtf8(errBuf, d, STDIO_STDERR_CAP_BYTES));
    child.on('error', (e) => finish(null, e.code === 'ENOENT' ? missingCommandHint(cfg.command) : `启动失败: ${e.message}`));
    child.on('close', (code) => {
      if (!done) {
        const stderr = Buffer.concat(errBuf.chunks).toString('utf8').trim();
        finish(null, stderr ? stderr.slice(0, 1200) : (code ? `子进程提前退出（退出码 ${code}）` : '子进程提前退出'));
      }
    });
    const send = (o) => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch {} };
    // 按行解析 JSON-RPC,拿到 id:2(tools/list)的 result 即完成。
    child.stdout.on('data', (d) => {
      if (done) return;
      stdoutBytes += Buffer.isBuffer(d) ? d.length : Buffer.byteLength(String(d), 'utf8');
      if (stdoutBytes > STDIO_STDOUT_CAP_BYTES) {
        finish(null, '标准输出超过 1 MiB 上限');
        return;
      }
      buf += d.toString('utf8');
      if (Buffer.byteLength(buf, 'utf8') > STDIO_STDOUT_CAP_BYTES) {
        finish(null, '标准输出超过 1 MiB 上限');
        return;
      }
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1 && msg.result) { // initialize 完成 → 通知 initialized + 请求 tools/list
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        } else if (msg.id === 2) {
          const tools = (msg.result?.tools || []).map((t) => ({ name: t.name, description: String(t.description || '').slice(0, 300) }));
          finish(tools);
        }
      }
    });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'claude-gui', version: '1' } } });
    timer = setTimeout(() => finish(null, '握手超时(server 无响应或不是标准 MCP stdio server)'), timeoutMs);
  });
}

// r360: 双引号专用成对无损命令行转义/解析（保留空参数 ""、单引号路径如 O'Connor、内部引号与尾部反斜杠）。
export function parseCommandLine(str) {
  const s = String(str ?? '');
  const tokens = [];
  let cur = '';
  let inQuote = false;
  let hasToken = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (!inQuote && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (inQuote) {
      if (ch === '\\') {
        let bs = 0;
        while (i + bs < s.length && s[i + bs] === '\\') bs += 1;
        if (i + bs < s.length && s[i + bs] === '"') {
          cur += '\\'.repeat(Math.floor(bs / 2));
          if (bs % 2 === 1) {
            cur += '"';
          } else {
            inQuote = false;
          }
          i += bs;
        } else {
          cur += '\\'.repeat(bs);
          i += bs - 1;
        }
        continue;
      }
      if (ch === '"') {
        inQuote = false;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return { command: tokens[0] || '', args: tokens.slice(1) };
}

export function formatCommandLine(command, args = []) {
  const raw = [];
  if (command !== undefined && command !== null && String(command) !== '') raw.push(String(command));
  if (Array.isArray(args)) {
    for (const a of args) raw.push(String(a ?? ''));
  }
  return raw.map((tok) => {
    if (tok === '') return '""';
    if (/\s|"/.test(tok)) {
      return `"${tok.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
    }
    return tok;
  }).join(' ');
}

async function readJsonFile(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf-8')); } catch { return fallback; }
}
async function writeJsonFile(path, data) {
  await mkdir(GUI_DIR, { recursive: true });
  await writeFile(path, JSON.stringify(data, null, 2) + '\n');
}
async function setAutoApprove(name, on) {
  const list = await readJsonFile(AUTOAPPROVE_FILE, []);
  const set = new Set(Array.isArray(list) ? list : []);
  if (on) set.add(name); else set.delete(name);
  await writeJsonFile(AUTOAPPROVE_FILE, [...set]);
}
async function setMeta(name, label) {
  const meta = await readJsonFile(META_FILE, {});
  if (label && label.trim()) meta[name] = { label: label.trim() };
  else delete meta[name];
  await writeJsonFile(META_FILE, meta);
}

/**
 * Parse `claude mcp list` output into structured data.
 * Format: "name: command - ✓ Connected" or "name: url (HTTP) - ✓ Connected"
 */
function parseMcpList(output) {
  const servers = [];
  const lines = output.trim().split('\n');

  for (const line of lines) {
    // Skip header/empty lines
    if (!line.trim() || line.includes('Checking MCP') || line.includes('health')) continue;

    // 状态图标:CLI 实际用 ✔/✘(U+2714/2718),早期匹配的 ✓/✗(U+2713/2717)对不上 →
    // 状态恒 unknown + 命令尾巴被 " - ✔ Connected" 污染。这里两套都收,外加 ! 需认证。
    // 名字用 (.+?) 非贪婪到首个 ": ":claude.ai connector 名含空格(如
    // "claude.ai Google Drive: https://... - ! Needs authentication"),\S+ 整行匹配不上被丢。
    const match = line.match(/^(.+?):\s+(.+?)(?:\s+-\s+([✓✔✗✘!])\s+(.+))?$/);
    if (match) {
      const [, name, command, statusIcon, statusText] = match;
      const isHttp = command.includes('(HTTP)') || command.startsWith('http');
      const cleanCommand = command.replace(/\s*\(HTTP\)\s*$/, '').trim();
      const status = (statusIcon === '!' || /needs\s+auth/i.test(statusText || '')) ? 'needs-auth'
        : (statusIcon === '✓' || statusIcon === '✔') ? 'connected'
        : (statusIcon === '✗' || statusIcon === '✘') ? 'disconnected'
        : 'unknown';

      servers.push({
        name,
        command: cleanCommand,
        transport: isHttp ? 'http' : 'stdio',
        status,
        source: 'claude mcp',
      });
    }
  }

  return servers;
}

// In-memory cache. `runClaude(['mcp', 'list'])` spawns the claude CLI, which
// takes ~2s cold start. Result is stable for a session, so cache it. Enable/
// disable mutations invalidate the cache below.
// r150 E3:缓存槽换成 utils/list-cache.js(原来是 mcpCache / mcpCacheAt / mcpRefreshing 三个变量)。
// 原来作废只是把缓存置空,拦不住已经在跑的构建:面板冷读起了一次后台完整刷新(健康检查几秒到几十秒),
// 这时停用一个插件,那次刷新跑完照样把停用之前读到的 MCP 列表写回缓存 —— 已停用插件带来的 MCP 又出现,
// 一直到缓存过期。现在作废会让此前开始的构建全部写不进来,并在有人等刷新时自动补跑一次。
const mcpListCache = makeListCache();
// Long TTL because mcp/plugin list rarely changes mid-session.
// Mutations (enable/disable) invalidate explicitly via invalidateMcpCache().
// Pass `?fresh=1` to force a refresh.
const MCP_CACHE_TTL_MS = 5 * 60_000;
// MCP 配置换代戳:每次增删改(含登录/登出/插件变动)touch 一次,chat.js 的常驻进程兼容键
// 计入其 mtime → 同会话下条消息自动换新进程加载新 MCP,无需重启会话。不能直接用
// ~/.claude.json 的 mtime(CLI 每次会话都写它,会杀死进程复用);选落盘文件而非内存 epoch:
// mtime 跨 server 重启稳定,内存变量重启归零会与旧兼容键撞车误复用。
const MCP_STAMP_FILE = join(GUI_DIR, 'mcp-config.stamp');
// 只清列表/详情内存缓存,不 touch 换代戳。用于"不改变常驻进程该加载什么 MCP"的变更
// (如 autoapprove:chat.js 权限判定时实时 readFileSync mcp-autoapprove.json,不经 query 起时定死,
// 无需换进程;touch 戳会让聊天中途勾选"自动执行"白白冷启动 ~5s)。
// 全市场可装插件列表缓存（r353 收敛至统一 memory-swr + 安全公开目录磁盘快照）
const AVAILABLE_PLUGINS_TTL_MS = 5 * 60_000;
const AVAILABLE_PLUGINS_BG_FAIL_COOLDOWN_MS = 60_000;
const AVAILABLE_PLUGINS_DISK_NAMESPACE = 'plugins-available';
const AVAILABLE_PLUGINS_DISK_KEY = 'official';
const AVAILABLE_PLUGINS_DISK_SCHEMA_VERSION = 1;
const availablePluginsSwr = createMemorySwr({
  ttlMs: AVAILABLE_PLUGINS_TTL_MS,
  maxEntries: 8,
  failCooldownMs: AVAILABLE_PLUGINS_BG_FAIL_COOLDOWN_MS,
});
let availablePluginsBgMergeTask = null;
const availablePluginsBgFailUntil = new Map(); // key -> timestamp

// 按 homedir() 隔离缓存已脱敏的受限态 MCP 列表，避免跨 HOME / 跨访问态串缓存
const MCP_RESTRICTED_CACHE_MAX = 8;
const mcpRestrictedCache = new Map(); // homedir -> { at, value }
let activeSyncTask = null;     // 当前活跃后台完整同步任务引用（防并发互相覆盖 syncing 状态）
let mcpSyncing = false;

function invalidateMcpListCache() {
  mcpListCache.invalidate();
  mcpRestrictedCache.clear();
  availablePluginsSwr.invalidate(); // 装/卸插件后 installed 标记会变,一并失效
  availablePluginsBgFailUntil.clear();
  try { invalidateDetailsCache(); } catch {}
}
setPluginCacheInvalidator(invalidateMcpListCache);

let pluginStampSeq = 0;
function pluginStampFilePath() {
  return join(homedir(), '.claude', 'gui', 'plugin-config.stamp');
}
// r318: 插件独立换代戳与全量缓存失效（与 mcp-config.stamp 分离，使热重载成功可仅同步插件键而不掩盖 MCP 改动）。
async function invalidatePluginCache() {
  invalidateMcpListCache();
  invalidateCatalog();
  const stampFile = pluginStampFilePath();
  try {
    await mkdir(dirname(stampFile), { recursive: true });
    await writeFile(stampFile, `${Date.now()}-${++pluginStampSeq}\n`);
  } catch {}
}
async function finalizePluginMutation(reason) {
  await invalidatePluginCache();
  const reload = await reloadLiveSessionsPlugins({ reason });
  notifyPluginsChanged({ reason, reload });
  return reload;
}
// 增删改 MCP(含登录/登出/插件变动):清缓存 + touch 换代戳,让 chat.js 常驻进程兼容键计入其
// mtime → 同会话下条消息自动换新进程加载新 MCP。不能直接用 ~/.claude.json 的 mtime(CLI 每次
// 会话都写它,会杀死复用);落盘文件而非内存 epoch(mtime 跨 server 重启稳定,内存变量重启归零
// 会与旧兼容键撞车误复用)。
function invalidateMcpCache() {
  invalidateMcpListCache();
  // r229:MCP / 插件的写操作之后,原生列表(命令、子代理、工具清单、插件内容)的缓存一并作废(旧值留作 stale 兜底)
  invalidateCatalog();
  mkdir(GUI_DIR, { recursive: true })
    .then(() => writeFile(MCP_STAMP_FILE, String(Date.now()) + '\n'))
    .catch(() => {}); // fire-and-forget:戳写失败只影响"下条消息自动生效",不阻塞主流程
}

// 直接读 ~/.claude.json 顶层 mcpServers(`claude mcp add -s user` 的真实落点)。
// 秒回、不做健康检查 —— 保证用户加的 MCP 一定显示,即便 `claude mcp list` 的健康检查
// 超时。(注:CLI 配置在 home 下的 .claude.json 文件,不是 .claude/settings.json。)
async function readUserMcpServers() {
  try {
    const j = JSON.parse(await readFile(resolveGlobalClaudeJsonPath(), 'utf-8'));
    const servers = j.mcpServers || {};
    return Object.entries(servers).map(([name, cfg]) => {
      const isHttp = cfg.type === 'http' || cfg.type === 'sse' || (!cfg.command && !!cfg.url);
      return {
        name,
        command: isHttp ? (cfg.url || '') : [cfg.command || '', ...(cfg.args || [])].join(' ').trim(),
        args: cfg.args || [],
        env: cfg.env ? Object.keys(cfg.env) : [],
        transport: isHttp ? (cfg.type || 'http') : 'stdio',
        status: 'unknown',
        source: 'config',
      };
    });
  } catch { return []; }
}

// 构建 MCP 列表。抽成函数供端点同步调用 + 后台刷新 + 启动预热复用。
// liveStatus=false: 跳过 `claude mcp list` 与 `claude plugin list` CLI 子进程（纯文件读 < 100ms 秒回），
//   用于冷加载首屏与公网受限态零 CLI 冷读。
// liveStatus=true: 补做健康检查与账号同步插件拉取，覆盖在线状态 + 发现 plugin/project 提供的 MCP。
async function buildMcpList({ liveStatus = true, signal = null } = {}) {
    const claudeDir = join(homedir(), '.claude');
    const guiDir = join(claudeDir, 'gui');
    const disabledFile = join(guiDir, 'disabled-mcp.json');
    const autoApproveFile = join(guiDir, 'mcp-autoapprove.json');
    const metaFile = join(guiDir, 'mcp-meta.json');
    const result = { mcpServers: [], plugins: [], external: [] };

    // 1a. 先从 ~/.claude.json 直接读已配置的 user-scope MCP —— 秒回、不依赖健康检查。
    const byName = new Map();
    for (const s of await readUserMcpServers()) {
      result.mcpServers.push(s);
      byName.set(s.name, s);
    }

    // 1b. (仅 liveStatus) TRY `claude mcp list`(健康检查慢且波动大,给 60s)覆盖在线状态 +
    //     补 plugin/project 提供的 MCP。失败/超时也无妨:上面已从配置文件给出列表,不致空。
    if (liveStatus) {
      try {
        const net = await buildMcpNetworkEnv({ baseEnv: process.env, mergeExtraEnv: false });
        const output = await runClaude(['mcp', 'list'], { timeout: 60000, env: net.env, signal });
        for (const ls of parseMcpList(output)) {
          const ex = byName.get(ls.name);
          if (ex) ex.status = ls.status;           // 已有(配置文件)→ 仅覆盖 live 状态
          else { result.mcpServers.push(ls); byName.set(ls.name, ls); } // plugin/project 提供的
        }
      } catch {}
    }

    // 2. Installed plugins (仅 liveStatus 时跑 `claude plugin list` 补齐启停与 claude.ai 同步插件)
    let pluginEnabled = {};
    let syncedPlugins = [];
    if (liveStatus) {
      try {
        const out = await runClaude(['plugin', 'list'], { timeout: 8000, signal });
        const parsed = parsePluginList(out);
        pluginEnabled = parsed.installed;
        syncedPlugins = parsed.synced;
      } catch {}
    }
    try {
      const pluginsData = JSON.parse(
        await readFile(join(claudeDir, 'plugins', 'installed_plugins.json'), 'utf-8')
      );
      const plugins = pluginsData.plugins || {};
      for (const [name, instances] of Object.entries(plugins)) {
        const inst = Array.isArray(instances) ? instances[0] : instances;
        const bareName = name.split('@')[0];
        result.plugins.push({
          name,
          version: inst.version || '?',
          scope: inst.scope || 'user',
          installPath: inst.installPath || '',
          installedAt: inst.installedAt || null,
          lastUpdated: inst.lastUpdated || null,
          enabled: pluginEnabled[bareName] !== undefined ? pluginEnabled[bareName] : true,
        });
      }
    } catch {}
    {
      const known = new Set(result.plugins.map((p) => p.name));
      for (const sp of syncedPlugins) {
        if (known.has(sp.name)) continue;
        known.add(sp.name);
        result.plugins.push({
          name: sp.name,
          version: sp.version || '?',
          scope: 'synced',
          source: 'synced',
          installPath: sp.path || '',
          installedAt: null,
          lastUpdated: null,
          enabled: sp.enabled,
        });
      }
    }

    // 4. External MCP projects
    try {
      const externalDir = join(claudeDir, 'external');
      const entries = await readdir(externalDir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = join(externalDir, entry.name);
        let type = 'unknown';
        let files = [];
        try {
          if (entry.isDirectory()) {
            type = 'directory';
            files = (await readdir(fullPath)).slice(0, 10);
          } else {
            type = 'file';
            const s = await stat(fullPath);
            files = [`${s.size} bytes`];
          }
        } catch {}
        result.external.push({ name: entry.name, type, files, path: fullPath });
      }
    } catch {}

    // 5. Merge disabled state
    try {
      const disabled = JSON.parse(await readFile(disabledFile, 'utf-8'));
      const liveNames = new Set(result.mcpServers.map((s) => s.name));
      let stale = false;
      for (const srv of result.mcpServers) {
        srv.enabled = true;
        if (disabled[srv.name]) { delete disabled[srv.name]; stale = true; } // 残留,清理
      }
      for (const [name, cfg] of Object.entries(disabled)) {
        if (liveNames.has(name)) continue;
        result.mcpServers.push({
          name,
          command: cfg.command || '',
          args: cfg.args || [],
          env: [],
          transport: cfg.transport || 'stdio',
          status: 'disconnected',
          enabled: false,
          disabledConfig: { ...cfg, env: undefined, raw: undefined },
        });
      }
      if (stale && liveStatus) { try { await writeDisabled(disabled); } catch {} }
    } catch {
      for (const srv of result.mcpServers) {
        srv.enabled = true;
      }
    }

    // 6. 附加 GUI 元数据:自动放行(autoApprove)+ 显示名(label)。
    try {
      const auto = new Set(await readJsonFile(autoApproveFile, []));
      const meta = await readJsonFile(metaFile, {});
      for (const srv of result.mcpServers) {
        srv.autoApprove = auto.has(srv.name);
        srv.label = meta[srv.name]?.label || '';
      }
    } catch {}

    return result;
}

// r353: 后台完整同步（含健康检查），强引用比对收敛 syncing 状态并经 WS 推送 mcp-synced。
// 支持预热队列按 userWaiters 解耦摘槽，已摘槽任务禁止广播与写缓存。
function refreshMcpCache({ isWarmup = false } = {}) {
  if (activeSyncTask && !activeSyncTask.detachedByWarmup) {
    if (!isWarmup) activeSyncTask.userWaiters += 1;
    return activeSyncTask;
  }
  const myTask = {
    controller: new AbortController(),
    userWaiters: isWarmup ? 0 : 1,
    detachedByWarmup: false,
    settled: false,
    promise: null,
  };
  activeSyncTask = myTask;
  mcpSyncing = true;

  myTask.promise = (async () => {
    const token = mcpListCache.begin();
    let ok = false;
    try {
      const result = await buildMcpList({ liveStatus: true, signal: myTask.controller.signal });
      if (!myTask.detachedByWarmup) {
        mcpListCache.commit(token, result);
        mcpRestrictedCache.clear();
        ok = true;
      }
    } catch {
      ok = false;
    } finally {
      myTask.settled = true;
      if (activeSyncTask === myTask) {
        activeSyncTask = null;
        mcpSyncing = false;
      }
      if (!myTask.detachedByWarmup) {
        try { broadcastLocalOnly({ type: 'mcp-synced', ok, updatedAt: Date.now() }); } catch {}
      }
    }
    return ok;
  })();

  return myTask;
}

/** 启动串行预热队列对接 MCP 后台同步：超时到点若无用户等待者同步摘槽、置 syncing=false、abort 且禁广播。 */
export async function warmupMcpCache({ timeoutMs = 8000 } = {}) {
  if (mcpListCache.peek()) return { status: 'hit' };
  const myTask = refreshMcpCache({ isWarmup: true });
  let timer = null;
  const timeoutToken = Symbol('mcp-warmup-timeout');
  try {
    const outcome = await Promise.race([
      myTask.promise.then(() => 'done', () => 'error'),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(timeoutToken), timeoutMs);
      }),
    ]);
    if (outcome !== timeoutToken) return { status: outcome };
    if (myTask.settled) return { status: 'done' };
    if (myTask.userWaiters > 0) return { status: 'handed-off' };
    myTask.detachedByWarmup = true;
    if (activeSyncTask === myTask) {
      activeSyncTask = null;
      mcpSyncing = false;
    }
    try { myTask.controller.abort(); } catch {}
    return { status: 'detached' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// GET /api/mcp — r353:
// - 本机冷启动 <100ms 走纯文件快路径返 syncing:true，随后后台 liveStatus:true 补齐并经 WS 推 mcp-synced；
// - 公网受限态带任意非空查询参数一律 403 LOCAL_ONLY；受限态无参冷读仅返回脱敏已配置服务及已有缓存，零 CLI 同步且直返 syncing:false；
// - ?fresh=1（仅本机）阻塞执行完整检查。
router.get('/mcp', async (req, res) => {
  const restricted = isTunnelRestrictedRead(req);
  if (restricted && hasAnyQueryParam(req)) {
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '该功能仅限电脑本机操作，公网受限访问已拦截',
    });
  }
  const sendBody = (body, syncing) => {
    const payload = { ...body, syncing: Boolean(syncing) };
    return res.json(restricted ? redactMcpPayloadForTunnel(payload) : payload);
  };

  if (restricted) {
    try {
      const liveHit = mcpListCache.peek();
      if (liveHit) {
        return sendBody(liveHit.value, false);
      }
      const homeKey = homedir();
      const cachedRestricted = mcpRestrictedCache.get(homeKey);
      if (cachedRestricted && Date.now() - cachedRestricted.at < MCP_CACHE_TTL_MS) {
        return res.json({ ...cachedRestricted.value, syncing: false });
      }
      const fast = await buildMcpList({ liveStatus: false });
      const redacted = redactMcpPayloadForTunnel(fast);
      mcpRestrictedCache.delete(homeKey);
      mcpRestrictedCache.set(homeKey, { at: Date.now(), value: redacted });
      while (mcpRestrictedCache.size > MCP_RESTRICTED_CACHE_MAX) {
        const oldestKey = mcpRestrictedCache.keys().next().value;
        mcpRestrictedCache.delete(oldestKey);
      }
      return res.json({ ...redacted, syncing: false });
    } catch (err) {
      console.warn('[mcp] restricted list error:', err?.code || err?.name || 'Error');
      return res.status(500).json({ error: '读取 MCP 服务列表失败' });
    }
  }

  const fresh = typeof req.query?.fresh === 'string' && req.query.fresh === '1';
  const hit = fresh ? null : mcpListCache.peek();
  if (hit) {
    const isExpired = Date.now() - hit.at >= MCP_CACHE_TTL_MS;
    if (isExpired) refreshMcpCache({ isWarmup: false });
    return sendBody(hit.value, mcpSyncing);
  }
  try {
    if (fresh) {
      const token = mcpListCache.begin();
      const result = await buildMcpList({ liveStatus: true });
      mcpListCache.commit(token, result);
      mcpRestrictedCache.clear();
      return sendBody(result, false);
    }
    const fast = await buildMcpList({ liveStatus: false });
    refreshMcpCache({ isWarmup: false });
    return sendBody(fast, true);
  } catch (err) {
    console.warn('[mcp] list error:', err?.code || err?.name || 'Error');
    return res.status(500).json({ error: '读取 MCP 服务列表失败' });
  }
});

// 启动回填:把当前所有已配置 MCP 同步进所有 agent(覆盖升级前就存在的 MCP、GUI 关闭期间
// 外部加的)。add-only 幂等——已含则 rewrite 返回 null 不写盘,无副作用。符合用户选择的
// "所有 agent 都能用所有 MCP"。删除 MCP 由 DELETE 端点同步移除,故此处只 add 当前集不会复活已删的。
if (process.env.NODE_ENV !== 'test' && process.env.CGUI_DISABLE_STARTUP_WARMUP !== '1') {
  let mcpBackfillStopped = false;
  const mcpBackfillTimer = setTimeout(async () => {
    if (mcpBackfillStopped) return;
    try {
      const names = (await readUserMcpServers()).map((s) => s.name);
      if (!mcpBackfillStopped && names.length) await syncMcpToAgents({ add: names });
    } catch {}
  }, 9000);
  mcpBackfillTimer.unref();
  registerShutdownTask('mcp-startup-backfill', () => {
    mcpBackfillStopped = true;
    clearTimeout(mcpBackfillTimer);
  }, { phase: 'kill' });
}

// Helper: read disabled MCP configs
async function readDisabled() {
  try {
    return JSON.parse(await readFile(DISABLED_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

async function writeDisabled(data) {
  await mkdir(GUI_DIR, { recursive: true });
  await writeFile(DISABLED_FILE, JSON.stringify(data, null, 2) + '\n');
}

// `claude mcp get` 冷启动 ~3s。编辑表单回填会打这个端点,缓存住让二次编辑秒开。
// 任何增删改(invalidateMcpCache)一并清空,避免回填到旧配置。
const detailsCache = new Map(); // name -> { at, out }
const DETAILS_TTL_MS = 5 * 60_000;
function invalidateDetailsCache() { detailsCache.clear(); }

// 请求头键名白名单:RFC 7230 token 字符集(字母数字与 !#$%&'*+.^_`|~-)。之前只放
// [A-Za-z0-9-],下划线等合法键(实抓 CLI 接受 X-Custom_Key)被静默丢弃 → 保存"成功"
// 但 server 实际没带该头,连接失败无线索。client/src/components/McpForm.jsx 内联同一
// regex 做提交前即时校验 —— 改这里必须同步那边。
export const HEADER_KEY_RE = /^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/;

// 从 `claude mcp get` 文本解析 Headers: 段(缩进的 `Key: value` 行,http/sse 才有)。
// 实抓(2026-07):get 输出明文值(add 输出才 [REDACTED]),可用于编辑回显。
// "禁用→启用带回 headers"与编辑回显全押在这个解析上 → export 供单测钉死
// (tests/unit/check-mcp-add-headers.mjs,含真实 `claude mcp get` 输出样本)。
export function parseHeadersFromDetails(details) {
  const headers = {};
  const section = String(details || '').split(/\n\s*Headers:/)[1];
  if (section) {
    for (const line of section.split('\n')) {
      if (/^To remove/.test(line.trim())) break;
      const hm = line.match(/^\s+([!#$%&'*+.^_`|~A-Za-z0-9-]+):\s?(.*)$/);
      if (hm) headers[hm[1]] = hm[2];
    }
  }
  return headers;
}

// 从 `claude mcp get` 文本解析 Environment: 段(缩进的 KEY=value 行,stdio 才有)。编辑回填与禁用的
// 回落路径共用;值里的空格 / = 原样保留(只按第一个 = 切键)。
function parseEnvFromDetails(details) {
  const env = {};
  const envSection = String(details || '').split(/Environment:/)[1];
  if (envSection) {
    for (const line of envSection.split('\n')) {
      if (/^To remove/.test(line.trim())) break;
      const em = line.match(/^\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (em) env[em[1]] = em[2];
    }
  }
  return env;
}

// r145 F2:禁用前取 CLI 落盘的原条目(args 数组边界、env、headers 及其它字段全保真),启用时
// `claude mcp add-json` 原样写回。只认 CLI 的真实落点:user = ~/.claude.json 顶层 mcpServers;
// local = ~/.claude.json 的 projects[目录].mcpServers;project = <目录>/.mcp.json。目录与 `claude mcp
// get / remove` 子进程同源:r249a 起 runClaude 固定在 CC-GUI 自有空目录起,这里也按它读(取真实路径,子进程的工作
// 目录就是真实路径)。不按后端进程的工作目录读:正式版那里是应用包内目录,以 npm 包方式启动时是启动处,都与子命令
// 所在目录不同,读写对不上。读不到返回 null → 回落解析 get 文本。
async function readMcpEntryForScope(name, scope) {
  const asEntry = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
  try {
    const own = ownEmptyDir();
    const dir = await realpath(own).catch(() => own);
    if (scope === 'project') {
      return asEntry(JSON.parse(await readFile(join(dir, '.mcp.json'), 'utf-8'))?.mcpServers?.[name]);
    }
    const j = JSON.parse(await readFile(resolveGlobalClaudeJsonPath(), 'utf-8'));
    if (scope === 'user') return asEntry(j?.mcpServers?.[name]);
    if (scope === 'local') return asEntry(j?.projects?.[dir]?.mcpServers?.[name]);
  } catch { /* 读不到(含自有空目录不可用)就回落文本解析 */ }
  return null;
}

async function readMcpEntryAcrossScopes(name, preferredScope = null) {
  const order = [];
  if (preferredScope && VALID_MCP_SCOPES.has(preferredScope)) order.push(preferredScope);
  for (const s of ['local', 'project', 'user']) {
    if (!order.includes(s)) order.push(s);
  }
  for (const s of order) {
    const cfg = await readMcpEntryForScope(name, s);
    if (cfg) return { cfg, scope: s };
  }
  return { cfg: null, scope: null };
}

async function getServerDetails(name) {
  try {
    assertSafeName(name);
    const hit = detailsCache.get(name);
    if (hit && (Date.now() - hit.at) < DETAILS_TTL_MS) return hit.out;
    const net = await buildMcpNetworkEnv({ baseEnv: process.env, mergeExtraEnv: false });
    const secrets = [...net.proxySecrets, ...extractProxySecretsFromEnv(process.env)];
    const out = await runClaude(['mcp', 'get', name], { env: net.env, redactSecrets: secrets });
    detailsCache.set(name, { at: Date.now(), out });
    return out;
  } catch {
    return null;
  }
}

const MCP_JSONRPC_ERR_MAX = 300;
const MCP_HTTP_PROBE_TIMEOUT_MS = 5000;
const MCP_HTTP_PROBE_MAX_BYTES = 16 * 1024;
const VALID_HTML_TAG_RE = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi;
const HTML_DECL_RE = /<![a-z][^<>]*>|<\?[^<>]*\?>/gi;

// 共享实现位于 native-catalog-parse.js，保持本模块原导出不变。
export { parseMcpServerMessage };

/**
 * 线性 O(n) 剥除 <script>...</script>、<style>...</style>（含未闭合尾部）与 <!-- ... --> 注释，
 * 避免指数回溯正则及脚本/样式正文泄露。
 */
function stripHtmlDangerousBlocks(input) {
  if (typeof input !== 'string' || !input) return '';
  const lower = input.toLowerCase();
  const len = input.length;
  let out = '';
  let i = 0;
  while (i < len) {
    const lt = lower.indexOf('<', i);
    if (lt < 0) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, lt);
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      if (end < 0) break;
      out += ' ';
      i = end + 3;
      continue;
    }
    let blockTag = '';
    for (const tag of ['script', 'style']) {
      if (lower.startsWith(`<${tag}`, lt)) {
        const after = lower[lt + 1 + tag.length];
        if (after === undefined || after === '>' || after === '/' || /\s/.test(after)) {
          blockTag = tag;
          break;
        }
      }
    }
    if (blockTag) {
      const gt = lower.indexOf('>', lt + 1 + blockTag.length);
      if (gt < 0) break;
      const closeNeedle = `</${blockTag}`;
      let searchFrom = gt + 1;
      let closeGt = -1;
      while (searchFrom < len) {
        const closeStart = lower.indexOf(closeNeedle, searchFrom);
        if (closeStart < 0) break;
        const afterClose = lower[closeStart + closeNeedle.length];
        if (afterClose === undefined || afterClose === '>' || /\s/.test(afterClose)) {
          closeGt = lower.indexOf('>', closeStart + closeNeedle.length);
          break;
        }
        searchFrom = closeStart + closeNeedle.length;
      }
      if (closeGt < 0) break;
      out += ' ';
      i = closeGt + 1;
      continue;
    }
    out += '<';
    i = lt + 1;
  }
  return out;
}

function stripHtmlTags(html, { decodeEntities = true } = {}) {
  let out = html.replace(HTML_DECL_RE, ' ').replace(VALID_HTML_TAG_RE, ' ');
  if (decodeEntities) {
    out = out
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&nbsp;/gi, ' ');
  }
  return out;
}

function extractHtmlTagText(html, tag) {
  const lower = html.toLowerCase();
  const openTag = `<${tag}`;
  const closeTag = `</${tag}`;
  let from = 0;
  while (from < lower.length) {
    const start = lower.indexOf(openTag, from);
    if (start < 0) return '';
    const after = lower[start + openTag.length];
    if (after && after !== '>' && !/\s/.test(after)) {
      from = start + openTag.length;
      continue;
    }
    const gt = lower.indexOf('>', start + openTag.length);
    if (gt < 0) return '';
    const end = lower.indexOf(closeTag, gt + 1);
    if (end < 0) return '';
    return cleanText(stripHtmlTags(html.slice(gt + 1, end)), MCP_JSONRPC_ERR_MAX);
  }
  return '';
}

function extractMessageFromJsonObject(parsed, { errorFieldOnly = false } = {}) {
  const obj = Array.isArray(parsed)
    ? parsed.find((x) => x && typeof x === 'object' && (x.error != null || (!errorFieldOnly && typeof x.message === 'string')))
    : parsed;
  if (!obj || typeof obj !== 'object') return '';
  if (obj.error !== undefined && obj.error !== null) {
    if (typeof obj.error === 'string') {
      const desc = typeof obj.error_description === 'string' && obj.error_description.trim()
        ? `${obj.error}: ${obj.error_description}`
        : obj.error;
      return cleanText(desc, MCP_JSONRPC_ERR_MAX);
    }
    if (typeof obj.error === 'object' && !Array.isArray(obj.error)) {
      const code = (typeof obj.error.code === 'number' || (typeof obj.error.code === 'string' && obj.error.code.trim()))
        ? String(obj.error.code).trim()
        : '';
      let msg = typeof obj.error.message === 'string' ? obj.error.message.trim() : '';
      const data = obj.error.data;
      const detail = typeof data === 'string'
        ? data.trim()
        : (data && typeof data === 'object' && typeof data.message === 'string' ? data.message.trim() : '');
      if (!msg && detail) msg = detail;
      else if (msg && detail && !msg.includes(detail)) msg = `${msg}: ${detail}`;
      if (msg) return cleanText(code ? `[${code}] ${msg}` : msg, MCP_JSONRPC_ERR_MAX);
      if (code) return cleanText(`JSON-RPC error [${code}]`, MCP_JSONRPC_ERR_MAX);
    }
  }
  if (errorFieldOnly) return '';
  if (typeof obj.message === 'string' && obj.message.trim()) return cleanText(obj.message, MCP_JSONRPC_ERR_MAX);
  if (typeof obj.detail === 'string' && obj.detail.trim()) return cleanText(obj.detail, MCP_JSONRPC_ERR_MAX);
  return '';
}

function extractSseJsonPayloads(raw) {
  const blocks = raw.split(/\r?\n\r?\n/);
  const payloads = [];
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (/^data:/i.test(line)) dataLines.push(line.slice(5).trim());
    }
    const joined = dataLines.join('\n').trim();
    if (joined) payloads.push(joined);
  }
  return payloads;
}

function extractSseErrorMessage(trimmed, { errorFieldOnly = false } = {}) {
  for (const payload of extractSseJsonPayloads(trimmed)) {
    if (!payload.startsWith('{') && !payload.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === 'object') {
        const msg = extractMessageFromJsonObject(parsed, { errorFieldOnly });
        if (msg) return msg;
      }
    } catch { /* 非 JSON 负载继续下一事件块 */ }
  }
  return '';
}

function looksLikeSseBody(trimmed) {
  return /^(?:event|data|id|retry):|^:/i.test(trimmed) && /(?:^|\r?\n)data:/i.test(trimmed);
}

/**
 * 从 HTTP 响应体提取清洗后的错误消息：
 * - JSON / 多事件 SSE JSON-RPC 2.0 错误体：提取 error.message（可附 [code] / data）或 message/detail；
 * - HTML 错误页（含常见块标签开头）：先线性剥除 script/style/注释，仅提取 <title>（或 <h1>）摘要，绝不透出原始 HTML；
 * - 纯文本：线性剥除危险块后仅替换合法标签形态，保留孤立 `<`（如 `Value < 10`），经 cleanText 清洗并截短（≤300 字符）。
 */
export function extractJsonRpcErrorMessage(body, contentType = '') {
  if (typeof body !== 'string') return '';
  const trimmed = body.trim();
  if (!trimmed) return '';
  const ct = String(contentType || '').toLowerCase();

  // SSE (text/event-stream)：按空行遍历全部事件块，避免首条 endpoint/心跳块遮蔽后续 JSON-RPC error 或泄露原始 event:/data:
  const isSseCt = ct.includes('text/event-stream');
  if (isSseCt || looksLikeSseBody(trimmed)) {
    const sseMsg = extractSseErrorMessage(trimmed);
    if (sseMsg) return sseMsg;
    if (isSseCt || looksLikeSseBody(trimmed)) return '';
  }

  // JSON（JSON-RPC 2.0 / REST 错误体）
  if (ct.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') return extractMessageFromJsonObject(parsed);
    } catch { /* 非合法 JSON 回落到后续判定 */ }
  }

  // HTML 错误页：先线性剥除 <script>/<style>（含未闭合尾部）与注释，只取标题摘要，无标题返回空串
  const looksHtml = ct.includes('text/html')
    || ct.includes('application/xhtml')
    || /^<(?:!doctype\b|html\b|head\b|body\b|\?xml\b|div\b|p\b|h[1-6]\b|script\b|style\b|section\b|main\b|pre\b|center\b)/i.test(trimmed);
  const safeMarkup = stripHtmlDangerousBlocks(trimmed);
  if (looksHtml) {
    const title = extractHtmlTagText(safeMarkup, 'title');
    if (title) return title;
    const h1 = extractHtmlTagText(safeMarkup, 'h1');
    if (h1) return h1;
    return '';
  }

  // 纯文本：仅剥除合法标签形态，不把孤立 `<`（如 `Value < 10 for <token>`）吞到下一个 `>`
  const plain = stripHtmlTags(safeMarkup, { decodeEntities: false });
  return cleanText(plain, MCP_JSONRPC_ERR_MAX);
}

async function readResponseTextCapped(res, maxBytes = MCP_HTTP_PROBE_MAX_BYTES) {
  if (!res) return '';
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        const remain = maxBytes - total;
        const slice = value.byteLength > remain ? value.subarray(0, remain) : value;
        chunks.push(slice);
        total += slice.byteLength;
        if (total >= maxBytes) break;
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    const merged = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    return merged.toString('utf8');
  }
  if (typeof res.text === 'function') {
    const t = await res.text();
    return Buffer.from(String(t || ''), 'utf8').subarray(0, maxBytes).toString('utf8');
  }
  return '';
}

export function hasStaticAuthHeader(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return false;
  return Object.keys(headers).some(
    (k) => k.toLowerCase() === 'authorization' && String(headers[k] ?? '').trim().length > 0,
  );
}

/**
 * 仅当 HTTP 401 的 WWW-Authenticate 明确携带 MCP OAuth 发现特征时才认 needs-auth，
 * 防止把使用 x-api-key 等自定义请求头的普通 401 服务误判为 OAuth 登录流程。
 */
export function isMcpOAuthWwwAuthenticate(headerValue) {
  const h = String(headerValue || '').trim();
  if (!h) return false;
  if (/\.well-known\/oauth-protected-resource/i.test(h)) return true;
  return /\bBearer\b/i.test(h) && /\bresource_metadata\s*=/i.test(h);
}

function shouldUseProxyForUrl(targetUrl, proxyUrl) {
  if (!proxyUrl || typeof proxyUrl !== 'string') return false;
  try {
    const u = new URL(targetUrl);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    return !isLoopbackProxyHost(host);
  } catch {
    return false;
  }
}

function createProxyAgentSafe(proxyUrl) {
  const normalized = parseProxyUrlLoose(proxyUrl)?.href;
  if (!normalized) return null;
  try {
    return new ProxyAgent(normalized);
  } catch {
    return null;
  }
}

/**
 * 对远程 HTTP MCP 端点发一次轻量无凭证 JSON-RPC initialize POST 探测，返回 { httpStatus, wwwAuthenticate, message }。
 * 严格守卫：先过 assertPublicBaseURL，redirect:'manual' 遇 3xx 忽略不跟，超时 ≤5000ms，响应体夹紧在 [1, 16KB]，可选走非回环代理。
 */
export async function probeHttpJsonRpcDetailed(url, {
  fetchImpl = null,
  proxyUrl = null,
  assertUrl = assertPublicBaseURL,
  timeoutMs = MCP_HTTP_PROBE_TIMEOUT_MS,
  maxBytes = MCP_HTTP_PROBE_MAX_BYTES,
} = {}) {
  const empty = { httpStatus: null, wwwAuthenticate: '', message: '' };
  try {
    await assertUrl(url);
  } catch {
    return empty;
  }
  const ac = new AbortController();
  const limitMs = Math.min(Math.max(100, Number(timeoutMs) || MCP_HTTP_PROBE_TIMEOUT_MS), MCP_HTTP_PROBE_TIMEOUT_MS);
  const rawMax = Number(maxBytes);
  const byteLimit = Number.isFinite(rawMax)
    ? Math.min(Math.max(1, Math.floor(rawMax)), MCP_HTTP_PROBE_MAX_BYTES)
    : MCP_HTTP_PROBE_MAX_BYTES;
  const timer = setTimeout(() => ac.abort(), limitMs);
  let agent = null;
  try {
    const init = {
      method: 'POST',
      redirect: 'manual',
      signal: ac.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'claude-gui', version: '1' },
        },
      }),
    };
    let r;
    if (fetchImpl) {
      r = await fetchImpl(url, init);
    } else if (shouldUseProxyForUrl(url, proxyUrl)) {
      agent = createProxyAgentSafe(proxyUrl);
      r = agent ? await undiciFetch(url, { ...init, dispatcher: agent }) : await fetch(url, init);
    } else {
      r = await fetch(url, init);
    }
    const httpStatus = Number.isFinite(r?.status) ? r.status : null;
    const wwwAuthenticate = r?.headers?.get?.('www-authenticate') || '';
    if (r.status >= 300 && r.status < 400) {
      r.body?.cancel?.().catch(() => {});
      return { httpStatus, wwwAuthenticate, message: '' };
    }
    const ct = r.headers?.get?.('content-type') || '';
    const text = await readResponseTextCapped(r, byteLimit);
    if (r.ok) {
      // 2xx 仅在响应体本身是 JSON-RPC error 对象（含多事件 SSE）时才提取，避免把 200 正常纯文本误报为错误
      const trimmed = text.trim();
      if (ct.toLowerCase().includes('text/event-stream') || looksLikeSseBody(trimmed)) {
        return { httpStatus, wwwAuthenticate, message: extractSseErrorMessage(trimmed, { errorFieldOnly: true }) };
      }
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          return { httpStatus, wwwAuthenticate, message: extractMessageFromJsonObject(parsed, { errorFieldOnly: true }) };
        } catch { /* ignore */ }
      }
      return { httpStatus, wwwAuthenticate, message: '' };
    }
    const extracted = extractJsonRpcErrorMessage(text, ct);
    return { httpStatus, wwwAuthenticate, message: extracted || `HTTP ${r.status}` };
  } catch {
    return empty;
  } finally {
    clearTimeout(timer);
    if (agent) agent.close().catch(() => {});
  }
}

export async function probeHttpJsonRpcError(url, opts = {}) {
  const res = await probeHttpJsonRpcDetailed(url, opts);
  return res.message;
}

/** 从 `claude mcp get` 输出中提取 `Status: ✘ ...` 之后的真实附带报错文本（过滤元数据与 To remove 提示行）。 */
function extractCliFailureBody(cleanOut) {
  const lines = String(cleanOut || '').split(/\r?\n/);
  const statusIdx = lines.findIndex((l) => /^\s*Status:\s*[✘✗]/i.test(l));
  const tail = statusIdx >= 0 ? lines.slice(statusIdx + 1) : lines;
  const kept = [];
  for (const raw of tail) {
    const t = raw.trim();
    if (!t) continue;
    if (/^To remove this server/i.test(t)) break;
    if (/^(?:Scope|Type|Command|Args|URL|Status|Headers|Environment):/i.test(t)) continue;
    kept.push(raw);
  }
  return kept.join('\n').trim();
}

const MCP_PING_TOTAL_BUDGET_MS = 50_000;

/**
 * GET /api/mcp/:name/ping
 * r360: <= 50s 硬总 deadline；跨作用域先读本地 cfg；统一经 buildMcpNetworkEnv 清理死回环代理、
 * 透传存活代理、保 NO_PROXY 与按需国内镜像二阶段回退；接管 CLI 2.1.358 `Not checked` 走直连 initialize；
 * 精确识别 OAuth `needs-auth`（不误判静态 Authorization 与普通 401）；响应全量脱敏密钥与含凭据代理。
 */
router.get('/mcp/:name/ping', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ error: '仅本机允许执行 MCP 连通探测', code: 'LOCAL_ONLY' });
  }
  const outerSecrets = [...extractProxySecretsFromEnv(process.env)];
  try {
    const { name } = req.params;
    assertSafeName(name);
    const start = Date.now();
    const deadline = start + MCP_PING_TOTAL_BUDGET_MS;
    const remMs = () => Math.max(0, deadline - Date.now());
    const clampTimeout = (ms, minMs = 1_000) => Math.max(minMs, Math.min(Math.floor(ms), Math.max(minMs, remMs())));

    // 步 0：跨作用域先读本地 cfg（local -> project -> user）
    const preferredScope = typeof req.query?.scope === 'string' && VALID_MCP_SCOPES.has(req.query.scope)
      ? req.query.scope
      : null;
    const { cfg } = await readMcpEntryAcrossScopes(name, preferredScope);
    const cfgSecrets = [
      ...collectMcpSecrets({ raw: cfg }),
      ...extractProxySecrets([cfg?.url]),
    ];
    outerSecrets.push(...cfgSecrets);
    const cfgIsHttp = Boolean(cfg && (cfg.type === 'http' || cfg.type === 'sse' || (!cfg.command && cfg.url)));
    const isStdioKnown = Boolean(cfg && !cfgIsHttp && cfg.command);

    // 步 1（<= 2s）：构建 CLI 网络环境
    const net1 = await buildMcpNetworkEnv({
      baseEnv: process.env,
      extraEnv: cfg?.env || null,
      mergeExtraEnv: false,
      command: isStdioKnown ? cfg.command : '',
      args: isStdioKnown && Array.isArray(cfg.args) ? cfg.args : [],
    });
    const allSecrets = [...cfgSecrets, ...net1.proxySecrets];
    outerSecrets.push(...net1.proxySecrets);
    const activeHttpProxyUrl = getEnvCI(net1.env, 'HTTPS_PROXY') || getEnvCI(net1.env, 'HTTP_PROXY') || null;
    const canMirrorRetry = isStdioKnown && net1.canMirrorFallback;

    let output = '';
    let cleanOut = '';
    let status = 'ok';
    let needsAuth = false;
    let viaMirror = false;
    let detail = '';
    let serverMessage = '';
    let stderr = '';
    let httpStatus = null;
    let usedDirectProbe = false;
    let effectiveProxyUsed = net1.proxyUsed;

    const runCliGet = async (envObj, timeoutMs) => {
      const r = await runClaude(['mcp', 'get', name], {
        timeout: timeoutMs,
        env: envObj,
        redactSecrets: allSecrets,
        returnBoth: true,
      });
      return `${r.stdout || ''}${r.stderr ? `\n${r.stderr}` : ''}`;
    };

    // 步 2：阶段 1 主探测
    const phase1BudgetMs = canMirrorRetry
      ? Math.min(18_000, Math.max(1_000, remMs()))
      : Math.min(38_000, Math.max(1_000, remMs() - 8_000));
    const phase1Deadline = Date.now() + phase1BudgetMs;
    let cliTimedOut = false;

    if (remMs() >= 1_000) {
      try {
        output = await runCliGet(net1.env, clampTimeout(phase1Deadline - Date.now()));
      } catch (err) {
        const errOut = `${err?.stderr ? String(err.stderr) : ''}\n${err?.message || ''}`.trim();
        if (/No MCP server (?:named|found)|\bServer not found\b/i.test(stripPluginAnsi(errOut))) {
          if (!cfg) {
            return res.status(404).json({ error: `未找到 MCP 服务器「${name}」`, code: 'MCP_NOT_FOUND' });
          }
          output = errOut;
          status = 'error';
          detail = '服务器在探测期间已被移除';
        } else {
          output = errOut;
          status = 'error';
          cliTimedOut = Boolean(err?.killed || err?.code === 'ETIMEDOUT' || /timed?\s*out/i.test(errOut));
          detail = cliTimedOut ? 'timeout' : (err?.message || 'failed');
        }
      }
    } else {
      status = 'error';
      detail = 'timeout';
      cliTimedOut = true;
    }

    cleanOut = stripPluginAnsi(output || '');
    if (/No MCP server (?:named|found)|\bServer not found\b/i.test(cleanOut)) {
      if (!cfg) {
        return res.status(404).json({ error: `未找到 MCP 服务器「${name}」`, code: 'MCP_NOT_FOUND' });
      }
      status = 'error';
      detail = '服务器在探测期间已被移除';
    }

    const urlMatch = cleanOut.match(/^\s*URL:\s*(https?:\/\/\S+)/m);
    const targetUrl = urlMatch ? urlMatch[1] : (cfgIsHttp && cfg?.url ? String(cfg.url).trim() : '');
    const isHttp = Boolean(targetUrl || cfgIsHttp);
    const staticAuth = hasStaticAuthHeader(cfg?.headers) || hasStaticAuthHeader(parseHeadersFromDetails(cleanOut));

    if (status === 'ok' && cleanOut) {
      if (/^\s*Status:\s*[✔✓]/m.test(cleanOut)) {
        status = 'ok';
        detail = 'connected';
      } else if (/^\s*Status:\s*[^\w\r\n]*Needs\s+authentication\b/mi.test(cleanOut)) {
        if (isHttp && !staticAuth) {
          status = 'needs-auth';
          needsAuth = true;
          detail = 'needs-auth';
        } else {
          status = 'error';
          needsAuth = false;
          detail = 'Authorization header rejected (HTTP 401)';
        }
      } else if (/^\s*Status:\s*-\s*Not\s+checked\b/mi.test(cleanOut)) {
        if (!isStdioKnown) {
          status = 'unknown';
          detail = 'folder-not-trusted';
        } else {
          usedDirectProbe = true;
          const directNet1 = await buildMcpNetworkEnv({
            baseEnv: process.env,
            extraEnv: cfg.env || null,
            mergeExtraEnv: true,
            command: cfg.command,
            args: Array.isArray(cfg.args) ? cfg.args : [],
          });
          allSecrets.push(...directNet1.proxySecrets);
          outerSecrets.push(...directNet1.proxySecrets);
          effectiveProxyUsed = directNet1.proxyUsed;
          const leftPhase1 = phase1Deadline - Date.now();
          if (leftPhase1 >= 1_000) {
            const pRes = await probeStdioInitialize(cfg, clampTimeout(leftPhase1), directNet1.env);
            if (pRes.ok) {
              status = 'ok';
              detail = 'connected';
            } else {
              status = 'error';
              detail = pRes.detail;
              serverMessage = pRes.serverMessage;
              stderr = pRes.stderr;
            }
          } else {
            status = 'error';
            detail = 'timeout';
          }
        }
      } else if (/^\s*Status:\s*[✘✗]|failed to connect|not connected|disconnected/mi.test(cleanOut)) {
        status = 'error';
        const m = cleanOut.match(/^\s*Status:\s*[✘✗]\s*([^\n]+)/m);
        detail = m ? m[1].trim() : 'not connected';
      } else if (/Connected/i.test(cleanOut)) {
        status = 'ok';
        detail = 'connected';
      }
    }

    // HTTP 探测（含 SSRF 守卫、redirect: manual、可选代理与精确 OAuth 401 发现判定）
    let urlAllowed = false;
    if (targetUrl && remMs() >= 2_000) {
      let headAgent = null;
      try {
        await assertPublicBaseURL(targetUrl);
        urlAllowed = true;
        const headTimeout = Math.min(4_000, Math.max(1_000, remMs() - 1_000));
        const headInit = { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(headTimeout) };
        let r;
        if (shouldUseProxyForUrl(targetUrl, activeHttpProxyUrl)) {
          headAgent = createProxyAgentSafe(activeHttpProxyUrl);
          r = headAgent ? await undiciFetch(targetUrl, { ...headInit, dispatcher: headAgent }) : await fetch(targetUrl, headInit);
        } else {
          r = await fetch(targetUrl, headInit);
        }
        httpStatus = r.status;
        const wwwAuthHead = r.headers?.get?.('www-authenticate') || '';
        r.body?.cancel?.().catch(() => {});
        if (httpStatus >= 300 && httpStatus < 400) throw new Error(`HTTP ${httpStatus} redirect`);
        if (status === 'error' && !staticAuth && httpStatus === 401 && isMcpOAuthWwwAuthenticate(wwwAuthHead)) {
          status = 'needs-auth';
          needsAuth = true;
          detail = 'needs-auth';
        } else if (httpStatus >= 500 && status === 'ok') {
          status = 'error';
          detail = `HTTP ${httpStatus}`;
        }
      } catch (err) {
        httpStatus = -1;
        if (status === 'ok' && !/Connected/i.test(cleanOut)) {
          status = 'error';
          detail = err.message;
        }
      } finally {
        if (headAgent) headAgent.close().catch(() => {});
      }
    }

    if (status === 'error' && !serverMessage) {
      serverMessage = parseMcpServerMessage(cleanOut);
    }
    if (status === 'error' && targetUrl && urlAllowed && (!serverMessage || (!staticAuth && (httpStatus === 401 || httpStatus === 405 || httpStatus === null))) && remMs() >= 2_500) {
      const httpProbe = await probeHttpJsonRpcDetailed(targetUrl, {
        proxyUrl: activeHttpProxyUrl,
        timeoutMs: Math.min(4_000, Math.max(1_000, remMs() - 1_000)),
      });
      if (httpProbe.httpStatus && (httpStatus === null || httpStatus === 405)) httpStatus = httpProbe.httpStatus;
      if (!staticAuth && httpProbe.httpStatus === 401 && isMcpOAuthWwwAuthenticate(httpProbe.wwwAuthenticate)) {
        status = 'needs-auth';
        needsAuth = true;
        detail = 'needs-auth';
        serverMessage = '';
      } else if (!serverMessage && httpProbe.message) {
        serverMessage = httpProbe.message;
      }
    }

    // stdio 失败且尚无真实 stderr（非 CLI 超时、非终局错）：走 mergeExtraEnv: true 抓早期 stderr
    if (
      status === 'error'
      && !isHttp
      && isStdioKnown
      && !stderr
      && !cliTimedOut
      && classifyMcpFailure(`${cleanOut}\n${detail}\n${serverMessage}`) !== 'terminal'
      && (canMirrorRetry ? remMs() >= 10_000 : remMs() >= 3_000)
    ) {
      const directNet1 = await buildMcpNetworkEnv({
        baseEnv: process.env,
        extraEnv: cfg.env || null,
        mergeExtraEnv: true,
        command: cfg.command,
        args: Array.isArray(cfg.args) ? cfg.args : [],
      });
      allSecrets.push(...directNet1.proxySecrets);
      stderr = await probeStdioStderr(cfg, Math.min(6_000, Math.max(1_000, remMs() - 1_000)), directNet1.env);
    }

    // 若 CLI 已在输出正文里直接附带了真实错误（如 401/403/404 终局错误导致跳过 probeStdioStderr），
    // 提取到 stderr / serverMessage，确保诊断文案完整透出而不被吞成裸 "Failed to connect"。
    if (status === 'error' && !stderr && !serverMessage) {
      const cliErrBody = extractCliFailureBody(cleanOut);
      if (cliErrBody) {
        if (isHttp) serverMessage = cliErrBody.slice(0, 1200);
        else stderr = cliErrBody.slice(0, 1200);
      }
    }

    // 步 3：阶段 2 国内主镜像回退（无代理、无私服、仅限网络/源故障、剩余预算 >= 8s）
    const combinedFailureText = [cleanOut, detail, serverMessage, stderr].filter(Boolean).join('\n');
    const failureKind = classifyMcpFailure(combinedFailureText);
    if (
      status === 'error'
      && canMirrorRetry
      && failureKind === 'network_or_registry'
      && remMs() >= 8_000
    ) {
      const net2 = await buildMcpNetworkEnv({
        baseEnv: process.env,
        extraEnv: cfg.env || null,
        mergeExtraEnv: usedDirectProbe,
        command: cfg.command,
        args: Array.isArray(cfg.args) ? cfg.args : [],
        mirrorProfile: 'cn',
      });
      allSecrets.push(...net2.proxySecrets);
      if (net2.mirrorApplied && remMs() >= 2_000) {
        const phase2Ms = Math.min(38_000, Math.max(1_000, remMs() - 1_000));
        if (usedDirectProbe) {
          const p2 = await probeStdioInitialize(cfg, phase2Ms, net2.env);
          if (p2.ok) {
            status = 'ok';
            needsAuth = false;
            viaMirror = true;
            detail = 'connected';
            serverMessage = '';
            stderr = '';
          } else {
            detail = p2.detail || detail;
            if (p2.serverMessage) serverMessage = p2.serverMessage;
            if (p2.stderr) stderr = p2.stderr;
          }
        } else {
          try {
            const out2 = await runCliGet(net2.env, phase2Ms);
            const cleanOut2 = stripPluginAnsi(out2);
            if (/^\s*Status:\s*[✔✓]/m.test(cleanOut2)) {
              status = 'ok';
              needsAuth = false;
              viaMirror = true;
              output = out2;
              detail = 'connected';
              serverMessage = '';
              stderr = '';
            } else if (/^\s*Status:\s*-\s*Not\s+checked\b/mi.test(cleanOut2) && remMs() >= 2_000) {
              const directNet2 = await buildMcpNetworkEnv({
                baseEnv: process.env,
                extraEnv: cfg.env || null,
                mergeExtraEnv: true,
                command: cfg.command,
                args: Array.isArray(cfg.args) ? cfg.args : [],
                mirrorProfile: 'cn',
              });
              allSecrets.push(...directNet2.proxySecrets);
              const p2 = await probeStdioInitialize(cfg, Math.min(38_000, Math.max(1_000, remMs() - 1_000)), directNet2.env);
              if (p2.ok) {
                status = 'ok';
                needsAuth = false;
                viaMirror = true;
                detail = 'connected';
                serverMessage = '';
                stderr = '';
              } else {
                detail = p2.detail || detail;
                if (p2.stderr) stderr = p2.stderr;
              }
            } else {
              output = out2;
              const m2 = cleanOut2.match(/^\s*Status:\s*[✘✗]\s*([^\n]+)/m);
              if (m2) detail = m2[1].trim();
            }
          } catch (err2) {
            const errOut2 = `${err2?.stderr ? String(err2.stderr) : ''}\n${err2?.message || ''}`.trim();
            if (errOut2) output = errOut2;
          }
        }
      }
    }

    if (stderr && /Could not find the `?uv`? binary/i.test(stderr)) {
      let uvHint = '';
      try { const hit = await detectUv(); if (hit?.installed && hit.path) uvHint = `\n(本机已检测到可用 uv:${hit.path})`; } catch {}
      stderr = 'PATH 上的 uvx 是 pip 残留的启动器:它只找自己同目录的 uv.exe,而那里没有,'
        + '于是挡住了真正可用的 uv。修复任选:① 在 GUI 里「编辑」该 MCP 直接保存(会自动改用真实 uv 的绝对路径);'
        + '② 删除报错路径里残留的 uvx.exe(或 pip uninstall uv)后重试。' + uvHint + '\n\n原始报错:\n' + stderr;
    }
    if (stderr && /ERR_MODULE_NOT_FOUND|Cannot find (package|module)/i.test(stderr)) {
      stderr = 'npx/uvx 缓存损坏(常见于 Windows)。修复:终端运行 `npm cache clean --force`,'
        + '或删除「用户目录\\AppData\\Local\\npm-cache\\_npx」后重试;uvx 则运行 `uv cache clean`。\n\n原始报错:\n'
        + stderr;
    }

    const safeOutput = redactSecretValues((output || '').slice(0, 1500), allSecrets);
    const safeDetail = redactSecretValues(detail, allSecrets);
    const safeServerMessage = redactSecretValues(serverMessage, allSecrets);
    const safeStderr = redactSecretValues(stderr, allSecrets);

    res.json({
      name,
      status,
      needsAuth: status === 'needs-auth',
      viaMirror: status === 'ok' && viaMirror,
      proxyUsed: viaMirror ? null : effectiveProxyUsed,
      ms: Date.now() - start,
      httpStatus,
      output: safeOutput,
      detail: safeDetail,
      serverMessage: safeServerMessage,
      stderr: safeStderr,
    });
  } catch (err) {
    res.status(err?.status || 400).json({ error: redactSecretValues(err?.message || '探测失败', outerSecrets) });
  }
});

// POST /api/mcp/:name/login — OAuth 授权:执行 `claude mcp login <name>`。
router.post('/mcp/:name/login', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作，公网受限访问已拦截' });
  }
  const secrets = [...extractProxySecretsFromEnv(process.env)];
  try {
    const { name } = req.params;
    assertSafeName(name);
    const net = await buildMcpNetworkEnv({
      baseEnv: process.env,
      mergeExtraEnv: false,
      forceRefreshProxy: Boolean(req.body?.forceRefreshProxy),
    });
    secrets.push(...net.proxySecrets);
    await runClaude(['mcp', 'login', name], {
      timeout: 180000,
      env: net.env,
      redactSecrets: secrets,
    });
    invalidateMcpCache();
    res.json({ ok: true, name });
  } catch (err) {
    if (err.killed) {
      return res.status(504).json({ error: '等待浏览器授权超时(3 分钟)。若已完成授权,点「刷新」查看状态;否则重新点登录。' });
    }
    const rawMsg = (err.stderr?.toString() || err.message || '').trim() || '登录失败';
    res.status(err?.status || 500).json({ error: redactSecretValues(rawMsg, secrets) });
  }
});

// POST /api/mcp/:name/logout — 清除该服务器已存储的 OAuth 凭证(claude mcp logout)。
router.post('/mcp/:name/logout', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作，公网受限访问已拦截' });
  }
  try {
    const { name } = req.params;
    assertSafeName(name);
    const secrets = extractProxySecretsFromEnv(process.env);
    await runClaude(['mcp', 'logout', name], { timeout: 15000, redactSecrets: secrets });
    invalidateMcpCache();
    res.json({ ok: true, name });
  } catch (err) {
    const secrets = extractProxySecretsFromEnv(process.env);
    const rawMsg = (err.stderr?.toString() || err.message || '').trim() || '登出失败';
    res.status(err?.status || 500).json({ error: redactSecretValues(rawMsg, secrets) });
  }
});

router.put('/mcp/:name/enable', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作，公网受限访问已拦截' });
  }
  const fallbackSecrets = [...extractProxySecretsFromEnv(process.env)];
  try {
    const { name } = req.params;
    assertSafeName(name);
    const disabled = await readDisabled();
    const config = Object.prototype.hasOwnProperty.call(disabled, name) ? disabled[name] : null;
    if (!config) return res.status(404).json({ error: 'Server not found in disabled list' });

    const scope = (config.scope === undefined || config.scope === null || config.scope === '')
      ? 'user'
      : String(config.scope);
    if (!VALID_MCP_SCOPES.has(scope)) {
      return res.status(400).json({ error: `非法的 MCP 作用域: ${scope}` });
    }

    const isHttp = config.transport === 'http' || config.transport === 'sse';
    const httpUrl = config.url || config.command;
    // 旧版禁用的 http/sse 服务器可能没存 URL(命令为空)→ 无法重建连接。给出可操作的
    // 错误而不是让 claude mcp add 报晦涩错误后开关弹回。用户删掉它重新添加即可(#3)。
    if (isHttp && (!httpUrl || !String(httpUrl).trim())) {
      return res.status(400).json({
        error: `无法启用「${name}」：该 ${config.transport} 服务器的连接地址(URL)未保存(早期版本禁用 http MCP 时丢了 URL)。请点删除后用「添加」重新填写 URL 即可。`,
      });
    }
    const secrets = [
      ...collectMcpSecrets({ env: config.env, headers: config.headers, raw: config.raw }),
      ...extractProxySecretsFromEnv(process.env, config.env, config.raw?.env),
      ...extractProxySecrets([httpUrl, config.raw?.url]),
    ];
    fallbackSecrets.push(...secrets);
    const useStdin = await cliSupportsAddJsonStdin(resolveClaude()?.path || null);
    let args;
    let stdin = null;
    if (config.raw && typeof config.raw === 'object' && !Array.isArray(config.raw)) {
      // r145 F2 / r313 / r360: 禁用时存了 CLI 原条目 → 若为 stdio 同步走 Windows 旧随包路径归一，
      // 支持 add-json - 时经 stdin 原样写回同一 scope,否则回退 argv。
      let rawToWrite = config.raw;
      if (!isHttp && typeof config.raw.command === 'string' && config.raw.command.trim()) {
        const winNorm = await normalizeWinStdioCommand(
          config.raw.command.trim(),
          Array.isArray(config.raw.args) ? config.raw.args.map(String) : [],
        );
        rawToWrite = { ...config.raw, command: winNorm.command, args: winNorm.args };
      }
      if (useStdin) {
        args = ['mcp', 'add-json', '-s', scope, name, '-'];
        stdin = JSON.stringify(rawToWrite);
      } else {
        args = ['mcp', 'add-json', '-s', scope, name, JSON.stringify(rawToWrite)];
      }
    } else if (useStdin) {
      // r313 / r360: 无 raw 的旧版禁用条目同样统一走 add-json - stdin，stdio 补 Windows 路径归一。
      let cfg;
      if (isHttp) {
        cfg = buildAddJsonConfig({ transport: config.transport, url: String(httpUrl).trim(), headers: config.headers || {} });
      } else {
        const winNorm = await normalizeWinStdioCommand(
          String(config.command || '').trim(),
          Array.isArray(config.args) ? config.args.map(String) : [],
        );
        cfg = buildAddJsonConfig({
          transport: 'stdio',
          command: winNorm.command,
          args: winNorm.args,
          env: config.env || {},
        });
      }
      args = ['mcp', 'add-json', '-s', scope, name, '-'];
      stdin = JSON.stringify(cfg);
    } else {
      // 旧 CLI 回退:按存下的字段重建 `mcp add`。
      if (!isHttp && (!config.command || !String(config.command).trim())) {
        return res.status(400).json({ error: '命令不能为空' });
      }
      args = ['mcp', 'add'];
      if (isHttp) args.push('--transport', config.transport);
      args.push('-s', scope);
      args.push(name);
      if (isHttp) {
        args.push(String(httpUrl).trim());
        // 禁用时存下的请求头原样带回,否则带 headers 的 server 启用后连不上。
        for (const [k, v] of Object.entries(config.headers || {})) {
          if (HEADER_KEY_RE.test(String(k).trim())) args.push('-H', `${String(k).trim()}: ${v ?? ''}`);
        }
      } else {
        const winNorm = await normalizeWinStdioCommand(
          String(config.command || '').trim(),
          Array.isArray(config.args) ? config.args.map(String) : [],
        );
        // -e 在名称之后、-- 之前(-e 是变长参数,-- 终止它),与 buildAddArgs 同口径。
        for (const [k, v] of Object.entries(config.env || {})) {
          if (k && String(k).trim()) args.push('-e', `${String(k).trim()}=${v ?? ''}`);
        }
        args.push('--', winNorm.command, ...winNorm.args);
      }
    }

    try {
      await runClaude(args, { timeout: 15000, stdin, redactSecrets: secrets, stripClaudeCode: true });
    } catch (e) {
      // "already exists" = 它其实已在 claude 注册(disabled.json 是残留)→ 当作启用
      // 成功,清理残留即可,不再把这当失败回滚开关。
      if (!/already exists/i.test(e.message || '') && !/already configured/i.test(e.message || '')) throw e;
    }

    delete disabled[name];
    await writeDisabled(disabled);
    invalidateMcpCache();
    res.json({ ok: true, name, enabled: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: redactSecretValues(err.message || '启用失败', fallbackSecrets) });
  }
});

router.put('/mcp/:name/disable', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作，公网受限访问已拦截' });
  }
  const secrets = [...extractProxySecretsFromEnv(process.env)];
  try {
    const { name } = req.params;
    assertSafeName(name);

    const details = await getServerDetails(name);
    if (!details) return res.status(404).json({ error: 'Server not found' });

    const config = { name };
    const cmdMatch = details.match(/Command:\s*(.+)/);
    const argsMatch = details.match(/Args:\s*(.+)/);
    const urlMatch = details.match(/URL:\s*(.+)/);
    const typeMatch = details.match(/Type:\s*(\S+)/);
    const scopeMatch = details.match(/Scope:\s*(.+?)(?:\s*\(|$)/m);

    config.transport = (typeMatch ? typeMatch[1] : 'stdio').toLowerCase();
    config.scope = scopeMatch ? scopeMatch[1].trim().toLowerCase().split(' ')[0] : 'user';
    if (config.transport === 'http' || config.transport === 'sse') {
      // http/sse 的连接地址在 `URL:` 字段,不是 `Command:`。以前只读 Command → http MCP
      // 被禁用后 url 丢失(存成空),再启用因缺 URL 失败、开关弹回(用户报告的 xiaohongshu #3)。
      const u = urlMatch ? urlMatch[1].trim() : (cmdMatch ? cmdMatch[1].trim() : '');
      config.url = u;
      config.command = u; // 兼容旧 enable 逻辑(它对 http 读 config.command 当 URL)
      config.args = [];
      config.headers = parseHeadersFromDetails(details); // 不存则禁用→启用会丢请求头,连不上
    } else {
      config.command = cmdMatch ? cmdMatch[1].trim() : '';
      config.args = argsMatch ? argsMatch[1].trim().split(/\s+/) : [];
      config.env = parseEnvFromDetails(details); // 回落路径至少不丢 env(带空格的参数边界只有原条目里有)
    }
    // r145 F2:原条目优先 —— 文本里 Args 已按空格拼平,带空格的参数无从还原;env 也只在原条目里完整。
    const raw = await readMcpEntryForScope(name, config.scope);
    if (raw) {
      config.raw = raw;
      if (config.transport === 'stdio') {
        if (typeof raw.command === 'string') config.command = raw.command;
        if (Array.isArray(raw.args)) config.args = raw.args.map(String);
        config.env = (raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) ? { ...raw.env } : {};
      }
    }
    secrets.push(
      ...collectMcpSecrets({ env: config.env, headers: config.headers, raw: config.raw }),
      ...extractProxySecretsFromEnv(config.env, config.raw?.env),
      ...extractProxySecrets([config.url, config.raw?.url]),
    );

    // r145 F2:disabled 表读不出(非法 JSON / 无权限)→ 409 拒写:当 {} 写回会冲掉此前所有禁用项,
    // 也不能往下 remove(条目没记上,配置就永久丢了)。读-改-写紧贴,中间不夹长耗时的 await。
    const guard = await assertWritable(DISABLED_FILE);
    const disabled = (guard.value && typeof guard.value === 'object' && !Array.isArray(guard.value)) ? guard.value : {};
    disabled[name] = config;
    await writeDisabled(disabled);

    const net = await buildMcpNetworkEnv({ baseEnv: process.env, mergeExtraEnv: false });
    secrets.push(...net.proxySecrets);
    await runClaude(['mcp', 'remove', name], { env: net.env, redactSecrets: secrets });
    invalidateMcpCache();
    res.json({ ok: true, name, enabled: false });
  } catch (err) {
    if (isConfigGuardError(err)) return sendConfigGuardError(res, err);
    res.status(err?.status || 500).json({ error: redactSecretValues(err?.message || '停用失败', secrets) });
  }
});

// r313/r360: 共享 4 步 MCP 表单输入规范化与校验（POST /mcp、PUT /mcp/:name/config、POST /mcp/preview-tools 共用）。
export async function normalizeMcpFormInput(body, droppedHeaderKeys = [], { requireName = true, platform = process.platform } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  // 步骤 1：基础字段、类型与控制字符（\r\n\0）校验
  if (requireName) assertSafeName(b.name);
  const rawScope = b.scope;
  if (rawScope !== undefined && rawScope !== null && rawScope !== '' && !VALID_MCP_SCOPES.has(String(rawScope))) {
    throw badRequestError(`非法的 MCP 作用域: ${rawScope}`);
  }
  const scope = VALID_MCP_SCOPES.has(rawScope) ? rawScope : 'user';
  const transport = ['stdio', 'http', 'sse'].includes(b.transport) ? b.transport : 'stdio';
  let cleanEnv = {};
  if (b.env !== undefined && b.env !== null && (typeof b.env !== 'object' || Array.isArray(b.env))) {
    throw badRequestError('环境变量格式必须是键值对象');
  }
  for (const [k, v] of Object.entries(b.env || {})) {
    const rawKey = String(k ?? '');
    const rawVal = String(v ?? '');
    if (CTRL_NL_NUL_RE.test(rawKey) || CTRL_NL_NUL_RE.test(rawVal)) {
      throw badRequestError('环境变量键值禁止包含换行或空字节');
    }
    const key = rawKey.trim();
    if (key) cleanEnv[key] = rawVal;
  }

  const hasTemplateId = b.templateId !== undefined && b.templateId !== null && b.templateId !== '';
  let templateId = null;
  if (hasTemplateId) {
    if (typeof b.templateId !== 'string' || !findBuiltinMcp(b.templateId)) {
      throw badRequestError(`未知的内置 MCP 模板: ${String(b.templateId)}`);
    }
    templateId = b.templateId;
  }

  // 步骤 2：按传输类型解析并校验协议 / 命令 / 参数
  if (transport === 'http' || transport === 'sse') {
    const rawUrl = String(b.url || '');
    if (CTRL_NL_NUL_RE.test(rawUrl)) throw badRequestError('URL 禁止包含换行或空字节');
    const url = rawUrl.trim();
    if (!url) throw badRequestError('URL 不能为空');
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw badRequestError('URL 格式不合法');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw badRequestError(`URL 仅允许 http:// 或 https:// 协议（禁止 ${parsedUrl.protocol}）`);
    }
    const cleanHeaders = {};
    if (b.headers !== undefined && b.headers !== null && (typeof b.headers !== 'object' || Array.isArray(b.headers))) {
      throw badRequestError('请求头格式必须是键值对象');
    }
    for (const [k, v] of Object.entries(b.headers || {})) {
      const rawKey = String(k ?? '');
      const rawVal = String(v ?? '');
      if (CTRL_NL_NUL_RE.test(rawKey) || CTRL_NL_NUL_RE.test(rawVal)) {
        throw badRequestError('请求头键值禁止包含换行或空字节');
      }
      const key = rawKey.trim();
      if (HEADER_KEY_RE.test(key)) cleanHeaders[key] = rawVal;
      else if (key) droppedHeaderKeys.push(key);
    }
    if (templateId) {
      cleanEnv = applyBuiltinMcpEnvCleanup(templateId, cleanEnv);
      if (b.allowIncomplete !== true) {
        const v = validateBuiltinMcpInput(templateId, { transport, url, env: cleanEnv, command: '', args: [] });
        if (!v.ok) throw badRequestError(v.message);
      }
    }
    return {
      name: requireName ? b.name : String(b.name || ''),
      scope,
      transport,
      url,
      headers: cleanHeaders,
      env: cleanEnv,
      commandLine: '',
      command: '',
      args: [],
      templateId,
    };
  }

  let command = '';
  let args = [];
  const hasStructuredCmd = typeof b.command === 'string' && b.command.trim().length > 0;
  const hasRawCommandLine = typeof b.commandLine === 'string' && b.commandLine.trim().length > 0;

  if (b.args !== undefined && !Array.isArray(b.args)) {
    throw badRequestError('args 必须是字符串数组');
  }
  if (hasStructuredCmd && (Array.isArray(b.args) || !hasRawCommandLine)) {
    if (CTRL_NL_NUL_RE.test(b.command)) throw badRequestError('命令禁止包含换行或空字节');
    command = b.command.trim();
    const list = Array.isArray(b.args) ? b.args : [];
    for (const item of list) {
      if (typeof item !== 'string') throw badRequestError('args 数组元素必须为字符串');
      if (CTRL_NL_NUL_RE.test(item)) throw badRequestError('命令参数禁止包含换行或空字节');
    }
    args = [...list];
  } else {
    const rawLine = typeof b.commandLine === 'string' ? b.commandLine : '';
    if (CTRL_NL_NUL_RE.test(rawLine)) throw badRequestError('命令行禁止包含换行或空字节');
    const parsed = parseCommandLine(rawLine);
    command = parsed.command;
    args = parsed.args;
  }

  if (!command) throw badRequestError('命令不能为空');
  if (command.startsWith('-')) throw badRequestError('命令不能以 - 开头');
  if (CTRL_NL_NUL_RE.test(command) || args.some((a) => CTRL_NL_NUL_RE.test(a))) {
    throw badRequestError('命令及参数禁止包含换行或空字节');
  }

  // 步骤 3：模板互斥键清洗与单一事实源必填校验
  if (templateId) {
    cleanEnv = applyBuiltinMcpEnvCleanup(templateId, cleanEnv);
    if (b.allowIncomplete !== true) {
      const v = validateBuiltinMcpInput(templateId, { transport: 'stdio', command, args, env: cleanEnv, url: '' });
      if (!v.ok) throw badRequestError(v.message);
    }
  }

  // 步骤 4：Windows 原生 PE 归一（node.exe + npx-cli.js / uvx.exe）及 cmd.exe 回退元字符拦截
  if (platform === 'win32') {
    const mergedWinEnv = { ...process.env, ...cleanEnv };
    const winNorm = await normalizeWinStdioCommand(command, args, { platform: 'win32', env: mergedWinEnv });
    command = winNorm.command;
    args = winNorm.args;
  }

  const commandLine = formatCommandLine(command, args);
  return {
    name: requireName ? b.name : String(b.name || ''),
    scope,
    transport: 'stdio',
    url: '',
    headers: {},
    env: cleanEnv,
    commandLine,
    command,
    args,
    templateId,
  };
}

// r313:组装 `claude mcp add-json` 的 JSON 配置对象(支持规范化输入或原始表单对象;http/sse 不附带无效 env)。
export function buildAddJsonConfig(input, droppedHeaderKeys = []) {
  const b = input && typeof input === 'object' ? input : {};
  const transport = ['stdio', 'http', 'sse'].includes(b.transport) ? b.transport : 'stdio';
  if (transport === 'http' || transport === 'sse') {
    const url = String(b.url || '').trim();
    if (!url) throw badRequestError('URL 不能为空');
    const cleanHeaders = {};
    for (const [k, v] of Object.entries(b.headers || {})) {
      const key = String(k || '').trim();
      if (HEADER_KEY_RE.test(key)) cleanHeaders[key] = String(v ?? '');
      else if (key) droppedHeaderKeys.push(key);
    }
    return {
      type: transport,
      url,
      ...(Object.keys(cleanHeaders).length ? { headers: cleanHeaders } : {}),
    };
  }
  let command = '';
  let args = [];
  if (typeof b.command === 'string' && b.command.trim() && Array.isArray(b.args)) {
    command = b.command.trim();
    args = b.args.map(String);
  } else {
    const parsed = parseCommandLine(b.commandLine);
    command = parsed.command;
    args = parsed.args;
  }
  if (!command) throw badRequestError('命令不能为空');
  const cleanEnv = {};
  for (const [k, v] of Object.entries(b.env || {})) {
    const key = String(k || '').trim();
    if (key) cleanEnv[key] = String(v ?? '');
  }
  return {
    type: 'stdio',
    command,
    args,
    ...(Object.keys(cleanEnv).length ? { env: cleanEnv } : {}),
  };
}

// export 供单测(tests/unit/check-mcp-add-headers.mjs)直接断言参数组装。
// droppedHeaderKeys(可选,调用方传入数组):收集因键名非法被丢弃的请求头键,
// 供 add/编辑端点在响应里带 warning —— 否则用户"保存成功"但该头没提交,连接失败无线索。
export function buildAddArgs({ name, transport, commandLine, command: rawCommand, args: rawCmdArgs, url, env, headers, scope }, droppedHeaderKeys = []) {
  const args = ['mcp', 'add'];
  if (transport === 'http' || transport === 'sse') args.push('-t', transport);
  args.push('-s', scope || 'user');
  // 名称必须在 -e 之前:`-e` 是变长参数(<env...>),若放名称前会把名称也当成 env 吞掉
  // ("Invalid environment variable format: <name>")。
  args.push(name);
  const envFlags = [];
  for (const [k, v] of Object.entries(env || {})) {
    if (k && k.trim()) envFlags.push('-e', `${k.trim()}=${v ?? ''}`);
  }
  if (transport === 'http' || transport === 'sse') {
    if (!url || !url.trim()) throw badRequestError('URL 不能为空');
    // 自定义请求头:每对一个 `-H "Key: Value"`(CLI 2026-07 实抓:-H, --header <header...>)。
    // 键名限 RFC 7230 token 字符,含冒号/空格的非法键整对丢弃并记入 droppedHeaderKeys
    // (键来自表单/注册表,是数据不是指令;只记键名不记值,避免密钥进日志/响应)。
    const headerFlags = [];
    for (const [k, v] of Object.entries(headers || {})) {
      const key = String(k || '').trim();
      if (HEADER_KEY_RE.test(key)) headerFlags.push('-H', `${key}: ${v ?? ''}`);
      else if (key) droppedHeaderKeys.push(key);
    }
    // url 在前,-H/-e 放末尾(变长参数在结尾不会吞掉其它位置参数)。
    args.push(url.trim(), ...headerFlags, ...envFlags);
  } else {
    const parsed = (typeof rawCommand === 'string' && rawCommand.trim())
      ? { command: rawCommand.trim(), args: Array.isArray(rawCmdArgs) ? rawCmdArgs.map(String) : [] }
      : parseCommandLine(commandLine);
    const { command, args: cargs } = parsed;
    if (!command) throw badRequestError('命令不能为空');
    // -e 在 -- 之前;-- 之后是子进程命令,会终止 -e 的变长吞噬。
    args.push(...envFlags, '--', command, ...cargs);
  }
  return args;
}

// 非法请求头键被丢弃时的响应 warning 文案(只含键名,不含值)。
function droppedHeaderWarning(keys) {
  return `请求头 ${keys.join('、')} 的键名含非法字符(仅允许字母数字与 !#$%&'*+.^_\`|~-),已忽略未提交,该 server 可能因此连不上。`;
}

// 跑 `claude mcp add` / `claude mcp add-json <name> -`。坑:同名已存在时它把 "already exists" 打到 **stderr** 且**退出码 0**
// (既不覆盖也不报错)→ runClaude 只取 stdout、execFileP 不 reject → 会"假成功"(GUI 显示
// 添加成功但其实没加上/没改)。这里捕获 stderr 显式检测,变成明确的 409 错误,并在失败出口脱敏凭据与屏蔽完整 args。
async function runMcpAdd(args, name, { stdin = null, redactSecrets = [] } = {}) {
  const exists = () => {
    const err = new Error(`MCP 服务器「${name}」已存在,未做修改。请先删除它,或改用「编辑」修改配置。`);
    err.status = 409;
    return err;
  };
  let res;
  try {
    res = await runClaude(args, {
      timeout: 20000,
      stdin,
      redactSecrets,
      stripClaudeCode: true,
      returnBoth: true,
    });
  } catch (e) {
    // 同名已存在时 claude mcp add **退出码非零** 且把 "already exists" 打到 stderr → 走这里。
    const stderr = (e.stderr?.toString() || e.message || '').trim();
    if (/already exists/i.test(stderr)) throw exists();
    throw sanitizeMcpCliError(e, redactSecrets, '添加失败', args); // 其它硬失败:抛脱敏后的上游 stderr
  }
  // 防御:万一某版本退出 0 仍把 already exists 打 stderr(此分支在 try 外,不会被上面 catch 吞)。
  if (/already exists/i.test(res.stderr || '')) throw exists();
}

// POST /api/mcp — 新增一个 MCP 服务器。
// body: { name, transport, commandLine?, command?, args?, url?, env?, headers?, scope?, autoApprove?, label?, templateId?, allowIncomplete? }
router.post('/mcp', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作，公网受限访问已拦截' });
  }
  try {
    const b = req.body || {};
    const droppedHeaderKeys = [];
    const norm = await normalizeMcpFormInput(b, droppedHeaderKeys);
    const secrets = [
      ...collectMcpSecrets({ env: norm.env, headers: norm.headers }),
      ...extractProxySecretsFromEnv(process.env, norm.env),
      ...extractProxySecrets([norm.url]),
    ];
    const useStdin = await cliSupportsAddJsonStdin(resolveClaude()?.path || null);
    if (useStdin) {
      const cfg = buildAddJsonConfig(norm);
      await runMcpAdd(['mcp', 'add-json', '-s', norm.scope, norm.name, '-'], norm.name, {
        stdin: JSON.stringify(cfg),
        redactSecrets: secrets,
      });
    } else {
      const args = buildAddArgs(norm, []);
      await runMcpAdd(args, norm.name, { redactSecrets: secrets });
    }
    await setAutoApprove(norm.name, !!b.autoApprove);
    await setMeta(norm.name, b.label);
    // 新增即启用:清掉可能存在的同名禁用残留
    try { const dis = await readDisabled(); if (dis[norm.name]) { delete dis[norm.name]; await writeDisabled(dis); } } catch {}
    try { await syncMcpToAgents({ add: [norm.name] }); } catch {} // 自动让所有 agent 能用这个 MCP
    invalidateMcpCache();
    const hint = norm.transport === 'stdio' ? await absCommandHint(norm.commandLine) : '';
    res.json({ ok: true, name: norm.name, ...(hint ? { hint } : {}), ...(droppedHeaderKeys.length ? { warning: droppedHeaderWarning(droppedHeaderKeys) } : {}) });
  } catch (err) {
    const fallbackSecrets = [
      ...collectMcpSecrets({ env: req.body?.env, headers: req.body?.headers }),
      ...extractProxySecretsFromEnv(process.env, req.body?.env),
      ...extractProxySecrets([req.body?.url]),
    ];
    res.status(err.status || 500).json({ error: redactSecretValues(err.message || '保存失败', fallbackSecrets) });
  }
});

// PUT /api/mcp/:name/config — 编辑:先 remove 再按新配置 add(claude 无 in-place 编辑)。
router.put('/mcp/:name/config', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作，公网受限访问已拦截' });
  }
  try {
    const { name } = req.params;
    assertSafeName(name);
    const b = req.body || {};
    const newName = b.name || name;
    const droppedHeaderKeys = [];
    const norm = await normalizeMcpFormInput({ ...b, name: newName }, droppedHeaderKeys);
    const secrets = [
      ...collectMcpSecrets({ env: norm.env, headers: norm.headers }),
      ...extractProxySecretsFromEnv(process.env, norm.env),
      ...extractProxySecrets([norm.url]),
    ];
    const useStdin = await cliSupportsAddJsonStdin(resolveClaude()?.path || null);
    const addStdin = useStdin ? JSON.stringify(buildAddJsonConfig(norm)) : null;
    const addArgs = useStdin
      ? ['mcp', 'add-json', '-s', norm.scope, newName, '-']
      : buildAddArgs(norm, []);
    // 改名场景:若目标名已被另一个服务器占用,必须在删除旧的之前拦下 —— 否则先 remove 旧的、
    // 再 add 撞 "already exists" 静默失败 → 旧服务器没了、新的没加上 = 数据丢失。
    if (newName !== name && ((await readMcpEntryAcrossScopes(newName)).cfg || await getServerDetails(newName))) {
      return res.status(409).json({ error: `目标名「${newName}」已被另一个 MCP 占用,换个名字或先删除它。` });
    }
    // 先移除旧的(各 scope 尽力删,忽略不存在错误),再加新的。
    for (const s of ['user', 'project', 'local']) {
      try { await runClaude(['mcp', 'remove', name, '-s', s], { redactSecrets: secrets }); } catch {}
    }
    try { const dis = await readDisabled(); if (dis[name]) { delete dis[name]; await writeDisabled(dis); } } catch {}
    await runMcpAdd(addArgs, newName, { stdin: addStdin, redactSecrets: secrets });
    // 改名时迁移 autoapprove / meta
    if (newName !== name) { await setAutoApprove(name, false); await setMeta(name, ''); }
    await setAutoApprove(newName, !!b.autoApprove);
    await setMeta(newName, b.label);
    // 改名:同步各 agent 的工具引用(旧名移除、新名加入);同名编辑无需动。
    if (newName !== name) { try { await syncMcpToAgents({ add: [newName], remove: [name] }); } catch {} }
    invalidateMcpCache();
    const hint = norm.transport === 'stdio' ? await absCommandHint(norm.commandLine) : '';
    res.json({ ok: true, name: newName, ...(hint ? { hint } : {}), ...(droppedHeaderKeys.length ? { warning: droppedHeaderWarning(droppedHeaderKeys) } : {}) });
  } catch (err) {
    const fallbackSecrets = [
      ...collectMcpSecrets({ env: req.body?.env, headers: req.body?.headers }),
      ...extractProxySecretsFromEnv(process.env, req.body?.env),
      ...extractProxySecrets([req.body?.url]),
    ];
    res.status(err.status || 500).json({ error: redactSecretValues(err.message || '保存失败', fallbackSecrets) });
  }
});

// DELETE /api/mcp/:name — 彻底删除(不进禁用列表):各 scope remove + 清理 GUI 元数据。
router.delete('/mcp/:name', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作，公网受限访问已拦截' });
  }
  const secrets = [...extractProxySecretsFromEnv(process.env)];
  try {
    const { name } = req.params;
    assertSafeName(name);
    const net = await buildMcpNetworkEnv({ baseEnv: process.env, mergeExtraEnv: false });
    secrets.push(...net.proxySecrets);
    for (const s of ['user', 'project', 'local']) {
      try { await runClaude(['mcp', 'remove', name, '-s', s], { env: net.env, redactSecrets: secrets }); } catch {}
    }
    try { const dis = await readDisabled(); if (dis[name]) { delete dis[name]; await writeDisabled(dis); } } catch {}
    await setAutoApprove(name, false);
    await setMeta(name, '');
    try { await syncMcpToAgents({ remove: [name] }); } catch {} // 删 MCP 同步移除各 agent 的 mcp__name__*
    invalidateMcpCache();
    res.json({ ok: true, name });
  } catch (err) {
    res.status(err?.status || 500).json({ error: redactSecretValues(err?.message || '删除失败', secrets) });
  }
});

// GET /api/mcp/:name/config — 取结构化配置供编辑表单回填(优先原始条目保真 args 边界,
// 禁用态读 disabled.json,兜底解析 claude mcp get)。返回 { name, transport, commandLine, command, args, url, env, headers, scope, autoApprove, label }。
router.get('/mcp/:name/config', async (req, res) => {
  try {
    const restricted = isTunnelRestrictedRead(req);
    const sendCfg = (payload) => {
      if (restricted) {
        res.setHeader('Cache-Control', 'no-store');
        return res.json(redactMcpPayloadForTunnel(payload));
      }
      return res.json(payload);
    };
    const { name } = req.params;
    assertSafeName(name);
    const autoApprove = (await readJsonFile(AUTOAPPROVE_FILE, [])).includes?.(name) || false;
    const label = (await readJsonFile(META_FILE, {}))[name]?.label || '';
    // 优先禁用态配置(结构化)
    const dis = await readDisabled();
    if (dis[name]) {
      const c = dis[name];
      const transport = c.transport || 'stdio';
      const cmd = transport === 'stdio' ? String(c.command || '') : '';
      const args = transport === 'stdio' && Array.isArray(c.args) ? c.args.map(String) : [];
      return sendCfg({
        name,
        transport,
        scope: c.scope || 'user',
        autoApprove,
        label,
        commandLine: transport === 'stdio' ? formatCommandLine(cmd, args) : '',
        ...(transport === 'stdio' ? { command: cmd, args } : {}),
        url: transport !== 'stdio' ? (c.url || c.command || '') : '',
        env: c.env || {},
        headers: c.headers || {},
      });
    }
    // 优先跨作用域读取真实原条目（无损保真 args 数组含空格/单引号/空串/尾反斜杠）
    const { cfg: rawCfg, scope: rawScope } = await readMcpEntryAcrossScopes(name);
    if (rawCfg) {
      const isHttp = rawCfg.type === 'http' || rawCfg.type === 'sse' || (!rawCfg.command && Boolean(rawCfg.url));
      const transport = isHttp ? (rawCfg.type || 'http') : 'stdio';
      const cmd = !isHttp && typeof rawCfg.command === 'string' ? rawCfg.command : '';
      const args = !isHttp && Array.isArray(rawCfg.args) ? rawCfg.args.map(String) : [];
      return sendCfg({
        name,
        transport,
        scope: rawScope || 'user',
        autoApprove,
        label,
        commandLine: !isHttp ? formatCommandLine(cmd, args) : '',
        ...(!isHttp ? { command: cmd, args } : {}),
        url: isHttp ? String(rawCfg.url || '') : '',
        env: (rawCfg.env && typeof rawCfg.env === 'object' && !Array.isArray(rawCfg.env)) ? rawCfg.env : {},
        headers: isHttp && rawCfg.headers && typeof rawCfg.headers === 'object' && !Array.isArray(rawCfg.headers) ? rawCfg.headers : {},
      });
    }
    if (restricted) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(404).json({ error: 'Server not found' });
    }
    const details = await getServerDetails(name);
    if (!details) return res.status(404).json({ error: 'Server not found' });
    const typeMatch = details.match(/Type:\s*(\S+)/);
    const cmdMatch = details.match(/Command:\s*(.+)/);
    const argsMatch = details.match(/Args:\s*(.+)/);
    const urlMatch = details.match(/URL:\s*(.+)/);
    const scopeMatch = details.match(/Scope:\s*(\S+)/);
    const transport = typeMatch ? typeMatch[1] : 'stdio';
    const cmd = cmdMatch ? cmdMatch[1].trim() : '';
    const cargs = argsMatch && argsMatch[1].trim() ? argsMatch[1].trim() : '';
    const parsedFallback = transport === 'stdio' ? parseCommandLine([cmd, cargs].filter(Boolean).join(' ')) : { command: '', args: [] };
    const env = parseEnvFromDetails(details);
    sendCfg({
      name,
      transport,
      scope: scopeMatch ? scopeMatch[1].trim().toLowerCase() : 'user',
      autoApprove,
      label,
      commandLine: transport === 'stdio' ? formatCommandLine(parsedFallback.command, parsedFallback.args) : '',
      ...(transport === 'stdio' ? { command: parsedFallback.command, args: parsedFallback.args } : {}),
      url: transport !== 'stdio' ? (urlMatch ? urlMatch[1].trim() : cmd) : '',
      env,
      headers: transport !== 'stdio' ? parseHeadersFromDetails(details) : {},
    });
  } catch (err) {
    const secrets = extractProxySecretsFromEnv(process.env);
    res.status(err?.status || 500).json({ error: redactSecretValues(err?.message || '读取配置失败', secrets) });
  }
});

// PUT /api/mcp/:name/autoapprove { on } — 单独切换"自动执行工具"。
router.put('/mcp/:name/autoapprove', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作，公网受限访问已拦截' });
  }
  try {
    const { name } = req.params;
    assertSafeName(name);
    await setAutoApprove(name, !!(req.body || {}).on);
    invalidateMcpListCache(); // autoapprove 运行时实时读,不换进程(不 touch 换代戳)
    res.json({ ok: true, name, autoApprove: !!(req.body || {}).on });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// r150c S6:名字以 - 开头(或 @ 后面那段以 - 开头)时,命令行会把它当成选项而不是插件名 —— 直接拒绝,
// 返回 400,不执行命令。字符集 / 长度不合法的仍走各接口原有的那条检查(行为不变)。
// 返回 true 表示已经回了 400,调用方直接 return。
function rejectOptionLikePluginName(name, res) {
  if (isSafePluginName(name)) return false;
  res.status(400).json({ error: '插件名不能以 - 开头' });
  return true;
}

// Plugin enable/disable — delegates to `claude plugin {enable|disable} <name>`.
// Accepts either bare name ("pua") or qualified ("pua@pua-skills"); CLI handles both.
// r150c S7:命令失败(含超时)时它可能其实已经生效,所以失败分支也把列表缓存作废 —— 否则面板随后读到的
// 还是缓存里的旧状态。只清列表缓存,不动换代戳(命令没确认成功,不让各会话白白换一次进程)。
// ran 区分"命令跑过"与"名字校验就没过":后者什么都没发生,不用作废。
router.put('/plugins/:name/enable', async (req, res) => {
  let ran = false;
  try {
    const { name } = req.params;
    if (!/^[A-Za-z0-9._@\-/]{1,100}$/.test(name)) throw new Error('invalid plugin name');
    if (rejectOptionLikePluginName(name, res)) return;
    ran = true;
    await runClaude(['plugin', 'enable', name], { timeout: 15000 });
    const reload = await finalizePluginMutation('enable');
    res.json({ ok: true, name, enabled: true, reload });
  } catch (err) {
    if (ran) invalidateMcpListCache();
    return sendPluginPublicError(res, err, { fallback: '启用失败' });
  }
});

router.put('/plugins/:name/disable', async (req, res) => {
  let ran = false;
  try {
    const { name } = req.params;
    if (!/^[A-Za-z0-9._@\-/]{1,100}$/.test(name)) throw new Error('invalid plugin name');
    if (rejectOptionLikePluginName(name, res)) return;
    ran = true;
    await runClaude(['plugin', 'disable', name], { timeout: 15000 });
    const reload = await finalizePluginMutation('disable');
    res.json({ ok: true, name, enabled: false, reload });
  } catch (err) {
    if (ran) invalidateMcpListCache();
    return sendPluginPublicError(res, err, { fallback: '停用失败' });
  }
});

// 更新插件到最新版:`claude plugin update <name@marketplace>`(官方说明:需重启会话生效)。
// 先 marketplace update 刷新目录再 plugin update,确保拉到真最新(与安装同一保险)。
router.post('/plugins/:name/update', async (req, res) => {
  try {
    const { name } = req.params;
    if (!/^[A-Za-z0-9._@\-/]{1,100}$/.test(name)) throw new Error('invalid plugin name');
    if (rejectOptionLikePluginName(name, res)) return;   // r150c S6(下面 mk 会单独传给命令行,@ 后那段也在校验之内)
    const mk = name.includes('@') ? name.split('@')[1] : '';
    const readVer = async () => {
      try {
        const cfg = cliConfigDir(process.env, homedir());
        const baseDir = !cfg.unsafe ? cfg.dir : CLAUDE_DIR;
        const reg = await readPluginJsonFile(join(baseDir, 'plugins', 'installed_plugins.json'), 'installed_plugins.json', { allowMissing: true });
        return reg?.plugins?.[name]?.[0]?.version || null;
      } catch { return null; }
    };
    const beforeVersion = await readVer(); // 更新前版本,用于判"其实没更新"
    if (mk) {
      try {
        await runClaude(['plugin', 'marketplace', 'update', mk], {
          timeout: PLUGIN_CLI_TIMEOUT_MS,
          env: await marketplaceProxyEnv(),
        });
      } catch {}
    }
    await runClaude(['plugin', 'update', name], { timeout: 90000 });
    const version = await readVer(); // 更新后版本(前端弹窗"已更新为 vX")
    // changed:版本号都在且变了=真更新;都在且没变=无更新;版本号缺失(无声明)=判不了(undefined),
    // 前端保留旧通用文案不误报版本。
    const changed = (version != null && beforeVersion != null) ? (version !== beforeVersion) : undefined;
    let reload;
    if (changed === false) {
      // r318: 版本无变化时仅失效内存缓存，不写 plugin-config.stamp，跳过热重载。
      invalidateMcpListCache();
      invalidateCatalog();
      reload = emptyPluginReloadSummary({ skippedUnchanged: true });
    } else {
      reload = await finalizePluginMutation('update');
    }
    res.json({ ok: true, name, version, changed, note: '已更新,新会话生效', reload });
  } catch (err) {
    return sendPluginPublicError(res, err, { fallback: '更新失败' });
  }
});

// 卸载插件:`claude plugin uninstall <name@marketplace>`。卸载后它在「添加插件」列表回到未安装态。
router.delete('/plugins/:name', async (req, res) => {
  try {
    const { name } = req.params;
    if (!/^[A-Za-z0-9._@\-/]{1,100}$/.test(name)) throw new Error('invalid plugin name');
    if (rejectOptionLikePluginName(name, res)) return;   // r150c S6
    await runClaude(['plugin', 'uninstall', name], { timeout: 30000 });
    const reload = await finalizePluginMutation('uninstall');
    res.json({ ok: true, name, reload });
  } catch (err) {
    return sendPluginPublicError(res, err, { fallback: '卸载失败' });
  }
});

// 官方插件一键安装。CM-5:marketplace 不仅要 add,还要 **update** 刷新本地缓存——否则
// 缓存停在旧 commit(没有后加入的插件如 code-review)→ install 报 "not found / 本地副本过期"
// (Windows 上常见,Mac 缓存恰新所以能装)。
// r29:add/update 都不得 catch{} 吞错——update 失败(无代理拉不动 GitHub / git 问题 / 30s
// 超时)时缓存停在旧 commit 或根本没有,install 必然 not found,用户只看到最终 install 的错,
// 真实原因(市场刷新失败)被吞。故:add 仅忽略「已存在」类幂等报错,其余带上 stderr 原文抛出;
// update 失败一律抛出。
const OFFICIAL_MARKETPLACE = 'claude-plugins-official';
const OFFICIAL_MARKETPLACE_REPO = 'anthropics/claude-plugins-official';
export const PLUGIN_CLI_TIMEOUT_MS = 120000;
const PLUGIN_PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'];
const PLUGIN_PROXY_KEY_NAMES_LOWER = new Set(['http_proxy', 'https_proxy', 'all_proxy']);
const PLUGIN_PUBLIC_RESPONSE_LIMIT = 16 * 1024;

export function pluginEnvWithoutProxy(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (PLUGIN_PROXY_KEY_NAMES_LOWER.has(key.toLowerCase())) delete env[key];
  }
  return env;
}

function rawPluginErrorText(err) {
  // 保尾截断:即便正则已有界,超长 stderr 仍会拖慢逐条 replace。凭证/错误码通常在尾部;
  // 最终输出还会被 PLUGIN_ERROR_FIELD_LIMIT(4096)再截,这里 16KB 只为封住处理成本。
  const text = err?.stderr?.toString() || err?.message || String(err || '');
  if (text.length <= 16384) return text;
  // 切口可能把键值劈在中间:残尾没有键可判,脱敏正则失配 → 值尾巴裸露(判官实测)。
  // 对齐到下一行边界再交给脱敏(键值同行,整行一起丢);全文无换行时丢首 256 字符兜底
  // (>256 的裸值残尾属已接受残余,见 t12c)。
  const cut = text.slice(-16384);
  const nl = cut.search(/[\r\n]/);
  return (nl >= 0 && nl < cut.length - 1) ? cut.slice(nl + 1) : cut.slice(256);
}

function errText(err) {
  return sanitizePluginErrorText(rawPluginErrorText(err));
}
// `marketplace add` 对已注册源的幂等报错(已存在不算失败)。export 仅为可单测。
export function isMarketplaceAddIdempotent(err) {
  return /already (added|exists|registered)|已存在|已经添加/i.test(errText(err));
}
// install 报「找不到/缓存过期」形态 → 值得刷新市场重试。export 仅为可单测。
export function isMarketplaceStaleError(err) {
  return /out of date|not found|marketplace update|本地副本/i.test(errText(err));
}

// Only transient transport failures are retryable. Authentication, permission, invalid input,
// and marketplace/plugin not-found errors deliberately stay terminal.
export function isRetryablePluginNetworkError(err) {
  // CLI stderr 带 ANSI 着色:`4\x1B[0m03` 这类序列会把 403 劈开,让"认证/权限终局"的
  // 否决判据整条失效 → 401/403 被当成网络抖动无限重试。先剥控制序列再判。
  const text = stripPluginAnsi(rawPluginErrorText(err));
  if (/\b(?:EACCES|EPERM)\b|permission denied|\b(?:401|403)\b|unauthorized|forbidden|\b(?:invalid (?:argument|option|name|marketplace|plugin|scope)|unknown option)\b|\b(?:plugin|marketplace)(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;:,]+))?\s+not found\b/i.test(text)) {
    return false;
  }
  return /\b(?:ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|ETIMEDOUT)\b|connection (?:reset|refused|timed out)|request timed out|socket hang up|network is unreachable|temporary failure in name resolution|DNS (?:lookup|resolution|query) (?:failed|failure)|(?:TLS|SSL) (?:handshake|connection) (?:failed|failure|error)|temporar(?:y|ily) (?:network (?:failure|error)|unavailable)|(?:network|operation) timeout/i.test(text);
}

// 「这个代理值得带给子进程吗」。r49a-②:与 version-check.js 的 liveProxy 同设计 ——
// 【只对回环地址判死】。企业/局域网代理(proxy.corp:80、TUN 网关)探不通的原因太多
// (ACL、只认 CONNECT、探测源不同),而这里判死是有牙的(会把代理从子进程 env 删掉),
// 误杀一个能用的代理 = 插件市场整条链路改走直连挂死,比不探活更糟。故非回环一律信任;
// 回环才发 TCP 探测(本机代理软件退了就是真死),超时 2000ms —— 600ms 对冷启动偏紧。
// 解析失败/端口非法仍判不可用(原语义):那种值给谁都是坏的。
export async function probePluginProxy(proxyUrl, probe = probeTcp) {
  try {
    const raw = String(proxyUrl || '').trim();
    if (!raw) return false;
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
    const defaults = { 'http:': 80, 'https:': 443, 'socks:': 1080, 'socks5:': 1080 };
    const port = Number(url.port) || defaults[url.protocol];
    if (!url.hostname || !port || port > 65535) return false;
    const host = url.hostname.replace(/^\[|\]$/g, ''); // IPv6 字面量带方括号,剥掉再探
    if (!isLoopbackProxyHost(host)) return true;
    return await probe(host, port, 2000);
  } catch {
    return false;
  }
}

// marketplace/add/update/install 共用的安全环境副本。四个继承代理逐一探活：死值只从
// 子进程副本删除，不修改父 env；可达值原样保留。自动探测结果也要可达，且只补空键。
export async function marketplaceProxyEnv(
  detect = detectLocalProxy,
  baseEnv = process.env,
  probe = probePluginProxy,
) {
  const env = stripShellRuntimeEnv(baseEnv);
  for (const key of Object.keys(env)) {
    if (!PLUGIN_PROXY_KEY_NAMES_LOWER.has(key.toLowerCase())) continue;
    const inherited = env[key];
    if (!inherited || !(await probe(inherited))) delete env[key];
  }
  // r318: 按小写协议逻辑键去重补缺：已有 all_proxy 或同时拥有 http_proxy + https_proxy 时跳过 detect()；
  // 否则仅补缺失协议键，绝不向已存在任意大小写变体的协议重复写入标准键（防 Windows 混合大小写冲突）。
  const aliveLower = new Set(
    Object.keys(env)
      .map((k) => k.toLowerCase())
      .filter((k) => PLUGIN_PROXY_KEY_NAMES_LOWER.has(k)),
  );
  if (!(aliveLower.has('all_proxy') || (aliveLower.has('http_proxy') && aliveLower.has('https_proxy')))) {
    const detected = await Promise.resolve().then(() => detect({ baseEnv: env })).catch(() => null);
    if (detected && await probe(detected)) {
      for (const key of PLUGIN_PROXY_KEYS) {
        if (!aliveLower.has(key.toLowerCase()) && !env[key]) env[key] = detected;
      }
    }
  }
  return env;
}

class PluginCliError extends Error {
  constructor(details) {
    const safeDetails = sanitizePluginPublicValue(details);
    super(safeDetails.message);
    this.name = 'PluginCliError';
    this.details = safeDetails;
  }
}

function pluginCliError(stage, error, messagePrefix = '') {
  if (error instanceof PluginCliError) {
    if (!messagePrefix) return error;
    return new PluginCliError({ ...error.details, message: `${messagePrefix}${error.details.message}` });
  }
  const timedOut = error?.killed === true || error?.timedOut === true || error?.code === 'ETIMEDOUT';
  const message = `${messagePrefix}${errText(error) || 'Claude CLI 执行失败'}`;
  return new PluginCliError({
    stage,
    code: timedOut ? 'CLI_TIMEOUT' : 'CLI_EXIT_NONZERO',
    retryable: timedOut || isRetryablePluginNetworkError(error),
    timeoutMs: PLUGIN_CLI_TIMEOUT_MS,
    message,
    killed: error?.killed === true,
    timedOut,
    cliExitCode: error?.code ?? null,
    signal: error?.signal ?? null,
  });
}

function proxyPreflightError(error) {
  return new PluginCliError({
    stage: 'proxy-preflight',
    code: 'PROXY_UNREACHABLE',
    retryable: true,
    timeoutMs: PLUGIN_CLI_TIMEOUT_MS,
    message: `代理连通性检查失败:${errText(error) || '无法生成安全子进程环境'}`,
    killed: false,
    timedOut: false,
    cliExitCode: null,
    signal: null,
  });
}

function firstPluginPublicText(value) {
  if (typeof value === 'string' && value.trim()) return value;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = firstPluginPublicText(entry);
      if (found) return found;
    }
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) {
      const found = firstPluginPublicText(entry);
      if (found) return found;
    }
  }
  return '';
}

function boundPluginPublicError(value, fallback) {
  const safeValue = sanitizePluginPublicValue(value);
  if (Buffer.byteLength(JSON.stringify({ error: safeValue }), 'utf8') <= PLUGIN_PUBLIC_RESPONSE_LIMIT) {
    return safeValue;
  }
  if (safeValue && typeof safeValue === 'object' && !Array.isArray(safeValue)
      && typeof safeValue.stage === 'string' && typeof safeValue.code === 'string') {
    return sanitizePluginPublicValue({
      stage: safeValue.stage,
      code: safeValue.code,
      retryable: !!safeValue.retryable,
      timeoutMs: safeValue.timeoutMs,
      message: safeValue.message || fallback,
      killed: !!safeValue.killed,
      timedOut: !!safeValue.timedOut,
      cliExitCode: safeValue.cliExitCode ?? null,
      signal: safeValue.signal ?? null,
    });
  }
  return sanitizePluginErrorText(firstPluginPublicText(safeValue) || fallback);
}

// The sole serializer for public /plugins failures. Install keeps its structured contract;
// legacy plugin routes keep their historical string/object shape, but all paths are redacted
// and bounded before Express serializes the response.
export function serializePluginPublicError(error, {
  structured = false,
  stage = 'plugin-install',
  fallback = '插件操作失败',
} = {}) {
  let publicError;
  if (structured) {
    publicError = error instanceof PluginCliError
      ? error.details
      : pluginCliError(stage, error, `${fallback}:`).details;
  } else if (error instanceof PluginCliError) {
    publicError = error.details;
  } else if (error && typeof error === 'object' && !(error instanceof Error)
      && !Buffer.isBuffer(error)) {
    publicError = error;
  } else {
    publicError = errText(error) || fallback;
  }
  const boundedError = boundPluginPublicError(publicError, fallback);
  return {
    status: structured && boundedError?.code === 'CLI_TIMEOUT' ? 504 : 500,
    body: { error: boundedError },
  };
}

function sendPluginPublicError(res, error, options) {
  const failure = serializePluginPublicError(error, options);
  return res.status(failure.status).json(failure.body);
}

async function runPluginCli(stage, args, { run = runClaude, env }) {
  try {
    return await run(args, {
      timeout: PLUGIN_CLI_TIMEOUT_MS,
      env,
      killTreeOnTimeout: true,
    });
  } catch (error) {
    throw pluginCliError(stage, error);
  }
}

// 注册(可选)+ 刷新 marketplace 缓存。失败带 stderr 原文抛出,不再静默。export 仅为可单测。
export async function ensureMarketplace({
  repo = null,
  marketplace,
  run = runClaude,
  detect = detectLocalProxy,
  env = null,
  baseEnv = process.env,
  probe = probePluginProxy,
}) {
  const childEnv = env || await marketplaceProxyEnv(detect, baseEnv, probe);
  if (repo) {
    try {
      await runPluginCli('marketplace-add', ['plugin', 'marketplace', 'add', repo], { run, env: childEnv });
    } catch (e) {
      if (!isMarketplaceAddIdempotent(e)) throw pluginCliError('marketplace-add', e, '注册插件市场失败:');
    }
  }
  try {
    await runPluginCli('marketplace-update', ['plugin', 'marketplace', 'update', marketplace], { run, env: childEnv });
  } catch (e) {
    throw pluginCliError('marketplace-update', e, `刷新插件市场「${marketplace}」失败:`);
  }
}

async function ensureOfficialMarketplace() {
  await ensureMarketplace({ repo: OFFICIAL_MARKETPLACE_REPO, marketplace: OFFICIAL_MARKETPLACE });
}

// r29:install 报「not found / out of date」形态 → 先刷新市场(刷新失败透出根因,不无谓重试),
// 再重试 install 一次;仍失败抛出完整因果链 + 可执行指引。export 仅为可单测。
export async function installPluginWithRefresh({
  name,
  marketplace,
  repo,
  run = runClaude,
  detect = detectLocalProxy,
  env = null,
  baseEnv = process.env,
  probe = probePluginProxy,
  directEnv = null,
}) {
  const target = `${name}@${marketplace}`;
  const refreshRepo = repo === undefined
    ? (marketplace === OFFICIAL_MARKETPLACE ? OFFICIAL_MARKETPLACE_REPO : null)
    : repo;
  const guide = `请检查网络/代理,或手动运行 claude plugin marketplace update ${marketplace} 后重试`;
  // 先尝试完全离线的本地缓存安装。此步不做代理探活，也不把代理传给 CLI，避免
  // CLI 即使命中缓存仍发出后台网络请求；只有缓存缺失、确需刷新时才探活并保留可达代理。
  const firstEnv = env || directEnv || pluginEnvWithoutProxy(baseEnv);
  try {
    await runPluginCli('plugin-install', ['plugin', 'install', target], { run, env: firstEnv });
    return;
  } catch (e) {
    if (!isMarketplaceStaleError(e)) throw e;
    const firstErr = errText(e);
    let childEnv = env;
    if (!childEnv) {
      try {
        childEnv = await marketplaceProxyEnv(detect, baseEnv, probe);
      } catch (error) {
        throw proxyPreflightError(error);
      }
    }
    try {
      await ensureMarketplace({ repo: refreshRepo, marketplace, run, detect, env: childEnv, baseEnv, probe });
    } catch (ue) {
      // 刷新本身就失败 = 根因在市场拉不动,直接给因果链(重试旧缓存无意义)。
      throw pluginCliError(ue?.details?.stage || 'marketplace-update', ue,
        `安装失败:${firstErr};已尝试刷新插件市场失败。${guide}；`);
    }
    try {
      await runPluginCli('plugin-install', ['plugin', 'install', target], { run, env: childEnv });
    } catch (e2) {
      throw pluginCliError('plugin-install', e2,
        `安装失败:已尝试刷新插件市场并重试仍失败(首次错误:${firstErr})。${guide}；`);
    }
  }
}

// GET /api/plugins/available?q=&fresh=1 — 全市场可装插件搜索(折叠式高级搜索)。
//   数据源:`claude plugin list --available --json`(CLI 已聚合所有已配置 marketplace 的可装项),
//   壳子原则:不自己爬网页。全量缓存 AVAILABLE_PLUGINS_TTL_MS,q 仅做内存过滤(名称/描述/来源)。
//   结果限量返回避免前端渲染上百条;total 供前端提示"细化关键词"。
// `claude plugin list --available --json` 的输出 → 前端条目。CLI 输出是外部数据,只取用到的字段。
// r73:带上 installCount(实测 278/279 条有值,是这批数据里唯一的真实热度信号)并**在服务端**
// 按它降序排 —— 路由是先过滤再 slice(LIMIT),排序放前端只会排到被截断后的那 60 条。
export function normalizeAvailablePlugins(parsed) {
  const installedBare = new Set(
    (parsed?.installed || []).map((p) => String(p?.id || '').split('@')[0]).filter(Boolean),
  );
  return (parsed?.available || [])
    .filter((a) => a && a.name)
    .map((a) => ({
      pluginId: a.pluginId || `${a.name}@${a.marketplaceName || ''}`,
      name: a.name,
      description: a.description || '',
      marketplace: a.marketplaceName || String(a.pluginId || '').split('@')[1] || '',
      installed: installedBare.has(a.name),
      // 缺失/非数字一律 0(排到末尾),不编造也不让 NaN 把排序搅乱
      installCount: Number.isFinite(a.installCount) ? a.installCount : 0,
    }))
    .sort((x, y) => y.installCount - x.installCount || x.name.localeCompare(y.name));
}

/** 落盘前净化：强制剥离本机 installed 标记，仅保留内置官方市场条目。 */
export function sanitizeAvailablePluginsForDisk(items) {
  return (Array.isArray(items) ? items : [])
    .filter((a) => a && a.name && a.marketplace === OFFICIAL_MARKETPLACE)
    .map((a) => ({
      pluginId: a.pluginId || `${a.name}@${OFFICIAL_MARKETPLACE}`,
      name: a.name,
      description: a.description || '',
      marketplace: OFFICIAL_MARKETPLACE,
      installCount: Number.isFinite(a.installCount) ? a.installCount : 0,
    }));
}

async function readInstalledPluginBareNames() {
  try {
    const raw = await readFile(join(homedir(), '.claude', 'plugins', 'installed_plugins.json'), 'utf-8');
    const parsed = JSON.parse(raw);
    const plugins = parsed?.plugins || {};
    const names = new Set();
    for (const key of Object.keys(plugins)) {
      const bare = String(key).split('@')[0];
      if (bare) names.add(bare);
    }
    return names;
  } catch {
    return new Set();
  }
}

async function hasNonOfficialMarketplaces() {
  try {
    const raw = await readFile(join(homedir(), '.claude', 'plugins', 'known_marketplaces.json'), 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const keys = Object.keys(parsed);
    return keys.some((k) => k && k !== OFFICIAL_MARKETPLACE);
  } catch {
    return false;
  }
}

function hydrateAvailablePlugins(items, installedBareSet) {
  return (Array.isArray(items) ? items : []).map((a) => ({
    ...a,
    installed: installedBareSet.has(a.name),
  }));
}

async function fetchAvailablePluginsLive({ signal } = {}) {
  const out = await runClaude(['plugin', 'list', '--available', '--json'], { timeout: 60000, signal });
  let parsed;
  try { parsed = JSON.parse(out); } catch { throw new Error('无法解析插件列表输出'); }
  const items = normalizeAvailablePlugins(parsed);
  const diskItems = sanitizeAvailablePluginsForDisk(items);
  await writePublicDiskCache(
    AVAILABLE_PLUGINS_DISK_NAMESPACE,
    AVAILABLE_PLUGINS_DISK_KEY,
    diskItems,
    { schemaVersion: AVAILABLE_PLUGINS_DISK_SCHEMA_VERSION },
  ).catch(() => {});
  return { items, fetchedAt: Date.now() };
}

function triggerAvailablePluginsBgSync({ bypassCooldown = false } = {}) {
  if (availablePluginsBgMergeTask) return availablePluginsBgMergeTask;
  const key = `all:${homedir()}`;
  const nowMs = Date.now();
  if (!bypassCooldown && (availablePluginsBgFailUntil.get(key) || 0) > nowMs) {
    return null;
  }
  availablePluginsBgMergeTask = (async () => {
    let ok = false;
    try {
      await availablePluginsSwr.get(key, fetchAvailablePluginsLive, { force: true });
      availablePluginsBgFailUntil.delete(key);
      ok = true;
    } catch {
      availablePluginsBgFailUntil.set(key, Date.now() + AVAILABLE_PLUGINS_BG_FAIL_COOLDOWN_MS);
      ok = false;
    } finally {
      availablePluginsBgMergeTask = null;
      try {
        broadcastLocalOnly({ type: 'plugins-available-synced', ok, updatedAt: Date.now() });
      } catch {}
    }
  })();
  return availablePluginsBgMergeTask;
}

export async function warmupAvailablePlugins({ timeoutMs = 8000 } = {}) {
  const key = `all:${homedir()}`;
  if (availablePluginsSwr.peek(key)) return { status: 'hit' };
  const snap = await readPublicDiskCache(
    AVAILABLE_PLUGINS_DISK_NAMESPACE,
    AVAILABLE_PLUGINS_DISK_KEY,
    { schemaVersion: AVAILABLE_PLUGINS_DISK_SCHEMA_VERSION },
  );
  const nonOfficial = await hasNonOfficialMarketplaces();
  if (snap && Array.isArray(snap.data) && !nonOfficial && (Date.now() - snap.savedAt) < AVAILABLE_PLUGINS_TTL_MS) {
    const installed = await readInstalledPluginBareNames();
    availablePluginsSwr.seed(key, {
      items: hydrateAvailablePlugins(snap.data, installed),
      fetchedAt: snap.savedAt,
    }, { updatedAt: snap.savedAt, onlyIfEmpty: true });
    return { status: 'disk-hit' };
  }
  return availablePluginsSwr.warmup(key, fetchAvailablePluginsLive, {
    timeoutMs,
    ttlMs: AVAILABLE_PLUGINS_TTL_MS,
  });
}

router.get('/plugins/available', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '该功能仅限电脑本机操作，公网受限访问已拦截',
    });
  }
  try {
    const fresh = typeof req.query?.fresh === 'string' && req.query.fresh === '1';
    const key = `all:${homedir()}`;
    let items;
    let cachedAt = null;
    let stale = false;

    if (!fresh) {
      const memHit = availablePluginsSwr.peek(key);
      if (memHit) {
        const installed = await readInstalledPluginBareNames();
        items = hydrateAvailablePlugins(memHit.value?.items, installed);
        cachedAt = memHit.updatedAt;
        stale = memHit.stale;
        if (stale) triggerAvailablePluginsBgSync();
      } else {
        const snap = await readPublicDiskCache(
          AVAILABLE_PLUGINS_DISK_NAMESPACE,
          AVAILABLE_PLUGINS_DISK_KEY,
          { schemaVersion: AVAILABLE_PLUGINS_DISK_SCHEMA_VERSION },
        );
        if (snap && Array.isArray(snap.data)) {
          const [installed, nonOfficial] = await Promise.all([
            readInstalledPluginBareNames(),
            hasNonOfficialMarketplaces(),
          ]);
          items = hydrateAvailablePlugins(snap.data, installed);
          cachedAt = snap.savedAt;
          const expired = (Date.now() - snap.savedAt) >= AVAILABLE_PLUGINS_TTL_MS;
          stale = nonOfficial || expired;
          if (!stale) {
            availablePluginsSwr.seed(key, { items, fetchedAt: snap.savedAt }, { updatedAt: snap.savedAt, onlyIfEmpty: true });
          } else {
            triggerAvailablePluginsBgSync();
          }
        }
      }
    }

    if (fresh) {
      availablePluginsBgFailUntil.delete(key);
    }

    if (!items) {
      const out = await availablePluginsSwr.get(key, fetchAvailablePluginsLive, { force: fresh });
      availablePluginsBgFailUntil.delete(key);
      const installed = await readInstalledPluginBareNames();
      items = hydrateAvailablePlugins(out.value?.items, installed);
      cachedAt = out.updatedAt;
      stale = Boolean(out.stale);
    }

    const q = String(req.query.q || '').trim().toLowerCase();
    const filtered = q
      ? items.filter((a) =>
          a.name.toLowerCase().includes(q) ||
          a.description.toLowerCase().includes(q) ||
          a.marketplace.toLowerCase().includes(q))
      : items;
    const LIMIT = 60;
    res.json({
      total: filtered.length,
      items: filtered.slice(0, LIMIT),
      cachedAt,
      stale,
    });
  } catch (err) {
    const isTimeout = Boolean(err?.killed || err?.code === 'CLI_TIMEOUT' || err?.name === 'TimeoutError' || err?.name === 'AbortError');
    if (isTimeout) {
      return res.status(504).json({ error: '获取插件列表超时，请稍后重试' });
    }
    return sendPluginPublicError(res, err, { fallback: '获取插件列表失败' });
  }
});

// POST /api/plugins/install { name, repo?, marketplace? }
//   官方插件:`claude plugin install <name>@claude-plugins-official`(非交互)。
//   CQ批次4:支持非官方源(如 ponytail)——传 repo(owner/repo) + marketplace,先
//   `marketplace add <repo>` + `marketplace update <marketplace>` 再装 `<name>@<marketplace>`。
router.post('/plugins/install', async (req, res) => {
  try {
    // r150c S6:name / marketplace / repo 三个都会作为命令行参数传给 claude,以 - 开头会被当成选项 —— 同样拒绝。
    // 这里沿用本接口原有的错误形态(结构化错误),不另出 400。
    const name = String(req.body?.name || '');
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(name) || name.startsWith('-')) throw new Error('invalid plugin name');
    const repo = req.body?.repo ? String(req.body.repo) : '';
    const marketplace = req.body?.marketplace ? String(req.body.marketplace) : OFFICIAL_MARKETPLACE;
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(marketplace) || marketplace.startsWith('-')) throw new Error('invalid marketplace');
    const isCustom = !!repo && marketplace !== OFFICIAL_MARKETPLACE;
    if (isCustom && (!/^[A-Za-z0-9._\/-]{1,100}$/.test(repo) || repo.startsWith('-'))) throw new Error('invalid repo');

    let childEnv = null;

    // r29:add/update 不得吞错(ensureMarketplace 失败带 stderr 原文抛出);
    // install 报「not found/out of date」时刷新市场重试一次,仍失败给完整因果链。
    // r31:不再把「注册+刷新(update)」作为安装前的硬前提 —— update 失败(断网/代理拉不动
    // GitHub/git 超时)会直接 500,挡住「本地缓存可装」的安装(r29 回归)。刷新交由
    // installPluginWithRefresh 在 install 报 not-found/过期形态时按需刷新重试。
    // 仅自定义源保留幂等 add 注册(未注册时 install 报 not found,由 installPluginWithRefresh
    // 的刷新重试兜底注册+刷新);官方源默认已注册,无需预注册/预刷新。
    if (isCustom) {
      try {
        childEnv = await marketplaceProxyEnv();
      } catch (error) {
        throw proxyPreflightError(error);
      }
      try {
        await runPluginCli('marketplace-add', ['plugin', 'marketplace', 'add', repo], {
          run: runClaude,
          env: childEnv,
        });
      } catch (e) {
        if (!isMarketplaceAddIdempotent(e)) throw pluginCliError('marketplace-add', e, '注册插件市场失败:');
      }
    }
    await installPluginWithRefresh({
      name, marketplace,
      // 显式自定义 repo 已在上方成功/幂等 add，刷新时只 update；未传 repo 时由 helper
      // 仅为 official marketplace 补官方 repo，第三方市场不会误加官方源。
      ...(isCustom ? { repo: null } : {}),
      env: childEnv,
    });
    const reload = await finalizePluginMutation('install');
    res.json({ ok: true, name, reload });
  } catch (err) {
    return sendPluginPublicError(res, err, {
      structured: true,
      stage: 'plugin-install',
      fallback: '安装失败',
    });
  }
});

// ── r318: Git URL 直装（预检 / 安装）与插件安全热重载 ─────────────────────────────────────
const MARKETPLACE_MANIFEST_MAX_BYTES = 1024 * 1024;
const MARKETPLACE_PLUGINS_LIMIT = 200;
const PLUGIN_GIT_ERROR_LIMIT = 1024;

function isPluginCliJsonObject(obj) {
  return Boolean(
    obj && typeof obj === 'object' && !Array.isArray(obj) && (
      typeof obj.outcome === 'string'
      || typeof obj.command === 'string'
      || typeof obj.marketplace === 'string'
      || typeof obj.failureCode === 'string'
      || (obj.shownCommand && typeof obj.shownCommand === 'object')
    ),
  );
}

function tryParsePluginJsonStream(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  try {
    const whole = JSON.parse(trimmed);
    if (isPluginCliJsonObject(whole)) return whole;
  } catch {}
  const lines = trimmed.split(/\r?\n/);
  // 1. 单行 JSON 逆向扫描
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const obj = JSON.parse(line);
      if (isPluginCliJsonObject(obj)) return obj;
    } catch {}
  }
  // 2. 前导/尾随非 JSON 警告行 + 多行缩进 JSON 回退切片解析（有界扫描，防二次开销）
  const endLines = [];
  const startLines = [];
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (t.startsWith('{')) startLines.push(i);
    if (t.endsWith('}')) endLines.push(i);
  }
  let attempts = 0;
  for (let ei = endLines.length - 1; ei >= 0 && attempts < 64; ei -= 1) {
    const endLine = endLines[ei];
    for (let si = startLines.length - 1; si >= 0 && attempts < 64; si -= 1) {
      const startLine = startLines[si];
      if (startLine >= endLine) continue;
      attempts += 1;
      try {
        const obj = JSON.parse(lines.slice(startLine, endLine + 1).join('\n'));
        if (isPluginCliJsonObject(obj)) return obj;
      } catch {}
    }
  }
  return null;
}

/**
 * 解析 `claude plugin ... --json` 输出：先整段 JSON.parse，失败则逆向逐行提取 JSON 对象，
 * stdout 无命中且 stderr 非空时对 stderr 兜底解析。
 */
export function parsePluginCliJson(stdout, stderr = '') {
  const fromOut = tryParsePluginJsonStream(stdout);
  if (fromOut) return fromOut;
  if (stderr) return tryParsePluginJsonStream(stderr);
  return null;
}

/** 检测 CLI 是否在任一阶段拒绝执行未经人工审批的安装命令或脚本（command_source / headersHelper）。 */
export function isPluginCommandConfirmationRequired(cliJson, rawText = '') {
  if (cliJson && typeof cliJson === 'object' && !Array.isArray(cliJson)) {
    if (cliJson.shownCommand && typeof cliJson.shownCommand === 'object') return true;
    if (/command_source_refused|headers_?helper.*refused/i.test(String(cliJson.failureCode || ''))) return true;
  }
  const plain = stripPluginAnsi(rawText || '');
  return /has not been reviewed yet, so it was not run|pass -y\/--yes to accept the command shown above/i.test(plain);
}

function sendGitPluginError(res, status, code, message, detail = null) {
  const safeCode = typeof code === 'string' && code ? code : 'CLI_EXIT_NONZERO';
  const safeError = sanitizePluginErrorText(message || '插件操作失败', PLUGIN_GIT_ERROR_LIMIT) || '插件操作失败';
  const body = { code: safeCode, error: safeError };
  if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
    body.detail = sanitizePluginPublicValue(detail);
  }
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > PLUGIN_PUBLIC_RESPONSE_LIMIT) {
    if (body.detail && typeof body.detail === 'object') {
      body.detail = sanitizePluginPublicValue({
        stage: body.detail.stage,
        code: body.detail.code,
        retryable: !!body.detail.retryable,
        timeoutMs: body.detail.timeoutMs,
        killed: !!body.detail.killed,
        timedOut: !!body.detail.timedOut,
        cliExitCode: body.detail.cliExitCode ?? null,
        signal: body.detail.signal ?? null,
      });
    }
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > PLUGIN_PUBLIC_RESPONSE_LIMIT) {
      delete body.detail;
    }
  }
  return res.status(status).json(body);
}

async function runGitPluginCli(stage, args, { run = runClaude, env }) {
  try {
    const out = await run(args, {
      timeout: PLUGIN_CLI_TIMEOUT_MS,
      env,
      killTreeOnTimeout: true,
      returnBoth: true,
    });
    const stdout = typeof out === 'string' ? out : String(out?.stdout ?? '');
    const stderr = typeof out === 'string' ? '' : String(out?.stderr ?? '');
    return { ok: true, stdout, stderr };
  } catch (error) {
    const stdout = String(error?.stdout ?? '');
    const stderr = String(error?.stderr ?? '');
    const cliError = pluginCliError(stage, error);
    return { ok: false, stdout, stderr, error, cliError };
  }
}

function cleanManifestField(value, maxLen) {
  if (typeof value !== 'string') return '';
  return stripPluginAnsi(value)
    .replace(/[\x00-\x1f\x7f\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

const PLUGIN_JSON_MAX_BYTES = 16 * 1024 * 1024;

async function readPluginJsonFile(filePath, label, { allowMissing = false, maxBytes = PLUGIN_JSON_MAX_BYTES } = {}) {
  let raw;
  try {
    raw = await readRegularFileCapped(filePath, maxBytes);
  } catch (err) {
    if (allowMissing && err?.code === 'ENOENT') return null;
    if (err?.code !== 'ENOENT') {
      console.error(`[plugins] 读取 ${label} 失败: ${sanitizePluginErrorText(err?.message || String(err), 200)}`);
    }
    throw err;
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    console.error(`[plugins] 解析 ${label} JSON 失败: ${sanitizePluginErrorText(err?.message || String(err), 200)}`);
    throw err;
  }
}

/**
 * 安全读取指定已注册市场的 `.claude-plugin/marketplace.json` 候选插件列表。
 * 强制校验 cfg.unsafe、known_marketplaces 自有属性、双 realpath + 跨平台子树边界、1MB 上限与 200 条上限；
 * 任何异常直接抛出 PluginGitUrlError，绝不回退执行其他列举命令。
 */
export async function readMarketplacePluginsSafely(marketplace, { env = process.env, home = homedir() } = {}) {
  if (!isStrictPluginIdentifier(marketplace)) {
    throw new PluginGitUrlError('MARKETPLACE_MANIFEST_INVALID', 400, '仓库市场名称不合法');
  }
  const cfg = cliConfigDir(env, home);
  if (cfg.unsafe) {
    throw new PluginGitUrlError('MARKETPLACE_PATH_UNSAFE', 400, 'CLAUDE_CONFIG_DIR 配置路径不安全，已拒绝读取市场清单');
  }
  let known;
  try {
    known = await readPluginJsonFile(join(cfg.dir, 'plugins', 'known_marketplaces.json'), 'known_marketplaces.json');
  } catch {
    throw new PluginGitUrlError('MARKETPLACE_MANIFEST_INVALID', 400, '无法读取已注册市场记录');
  }
  if (!known || typeof known !== 'object' || Array.isArray(known) || !Object.hasOwn(known, marketplace)) {
    throw new PluginGitUrlError('MARKETPLACE_MANIFEST_INVALID', 400, '未找到对应的已注册市场记录');
  }
  const entry = known[marketplace];
  if (!entry || typeof entry !== 'object' || typeof entry.installLocation !== 'string' || !entry.installLocation) {
    throw new PluginGitUrlError('MARKETPLACE_MANIFEST_INVALID', 400, '市场记录缺少有效的本地目录路径');
  }

  const baseDir = join(cfg.dir, 'plugins', 'marketplaces');
  let realBase;
  let realInstall;
  try {
    realBase = await realpath(baseDir);
    realInstall = await realpath(entry.installLocation);
  } catch {
    throw new PluginGitUrlError('MARKETPLACE_PATH_UNSAFE', 400, '市场目录不存在或路径校验失败');
  }
  if (!isStrictlyInsideDir(realBase, realInstall)) {
    throw new PluginGitUrlError('MARKETPLACE_PATH_UNSAFE', 400, '市场目录越出配置目录边界，已拒绝读取');
  }

  const manifestPath = join(realInstall, '.claude-plugin', 'marketplace.json');
  let realManifest;
  try {
    realManifest = await realpath(manifestPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new PluginGitUrlError(
        'MARKETPLACE_MANIFEST_MISSING',
        400,
        '该仓库缺少 .claude-plugin/marketplace.json 市场清单，暂不支持裸单插件仓库',
      );
    }
    throw new PluginGitUrlError('MARKETPLACE_PATH_UNSAFE', 400, '市场清单路径校验失败');
  }
  if (!isStrictlyInsideDir(realInstall, realManifest)) {
    throw new PluginGitUrlError('MARKETPLACE_PATH_UNSAFE', 400, '市场清单符号链接越出仓库目录边界，已拒绝读取');
  }

  let st;
  try {
    st = await stat(realManifest);
  } catch {
    throw new PluginGitUrlError('MARKETPLACE_MANIFEST_INVALID', 400, '无法访问市场清单文件');
  }
  if (!st.isFile() || st.size > MARKETPLACE_MANIFEST_MAX_BYTES) {
    throw new PluginGitUrlError('MARKETPLACE_MANIFEST_INVALID', 400, '市场清单非普通文件或超过 1MB 大小上限');
  }

  let manifest;
  try {
    manifest = await readPluginJsonFile(realManifest, 'marketplace.json', { maxBytes: MARKETPLACE_MANIFEST_MAX_BYTES });
  } catch {
    throw new PluginGitUrlError('MARKETPLACE_MANIFEST_INVALID', 400, '市场清单 JSON 解析失败');
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || !Array.isArray(manifest.plugins)) {
    throw new PluginGitUrlError('MARKETPLACE_MANIFEST_INVALID', 400, '市场清单缺少有效的 plugins 列表');
  }

  let installedPlugins = null;
  try {
    const reg = await readPluginJsonFile(join(cfg.dir, 'plugins', 'installed_plugins.json'), 'installed_plugins.json', { allowMissing: true });
    if (reg && typeof reg === 'object' && reg.plugins && typeof reg.plugins === 'object' && !Array.isArray(reg.plugins)) {
      installedPlugins = reg.plugins;
    }
  } catch {}

  const seen = new Set();
  const plugins = [];
  for (const raw of manifest.plugins) {
    if (plugins.length >= MARKETPLACE_PLUGINS_LIMIT) break;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (!isStrictPluginIdentifier(raw.name) || seen.has(raw.name)) continue;
    seen.add(raw.name);
    const fullId = `${raw.name}@${marketplace}`;
    const regEntry = installedPlugins && Object.hasOwn(installedPlugins, fullId) ? installedPlugins[fullId] : null;
    const installed = Array.isArray(regEntry) ? regEntry.length > 0 : Boolean(regEntry);
    plugins.push({
      name: raw.name,
      description: cleanManifestField(raw.description, 300),
      version: cleanManifestField(raw.version, 64),
      installed,
    });
  }
  return plugins;
}

function marketplaceSourceMatchesSpec(source, parsed) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  const srcRef = (typeof source.ref === 'string' && source.ref) ? source.ref : null;
  if (source.source === 'git' && typeof source.url === 'string') {
    if (srcRef === parsed.ref && source.url === parsed.normalizedUrl) return true;
    if (srcRef === null && source.url === parsed.canonicalSpec) return true;
    try {
      const norm = normalizePluginGitUrl(source.url);
      const effectiveRef = srcRef ?? norm.ref;
      return norm.normalizedUrl === parsed.normalizedUrl && effectiveRef === parsed.ref;
    } catch {
      return false;
    }
  }
  if (source.source === 'github' && typeof source.repo === 'string') {
    if (parsed.protocol !== 'https' || parsed.host !== 'github.com' || parsed.port !== null) return false;
    if (srcRef !== parsed.ref) return false;
    const srcRepo = source.repo.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    const dstRepo = parsed.repoPath.replace(/\.git$/i, '');
    return srcRepo.toLowerCase() === dstRepo.toLowerCase();
  }
  return false;
}

async function findReusableMarketplaceForSpec(parsed, { env = process.env, home = homedir() } = {}) {
  const cfg = cliConfigDir(env, home);
  if (cfg.unsafe) {
    throw new PluginGitUrlError('MARKETPLACE_PATH_UNSAFE', 400, 'CLAUDE_CONFIG_DIR 配置路径不安全，已拒绝安装');
  }
  let known;
  try {
    known = await readPluginJsonFile(join(cfg.dir, 'plugins', 'known_marketplaces.json'), 'known_marketplaces.json', { allowMissing: true });
  } catch {
    return null;
  }
  if (!known || typeof known !== 'object' || Array.isArray(known)) return null;
  const baseDir = join(cfg.dir, 'plugins', 'marketplaces');
  for (const mktName of Object.keys(known)) {
    if (!Object.hasOwn(known, mktName) || !isStrictPluginIdentifier(mktName)) continue;
    const entry = known[mktName];
    if (!entry || typeof entry !== 'object') continue;
    if (!marketplaceSourceMatchesSpec(entry.source, parsed)) continue;
    if (typeof entry.installLocation !== 'string' || !entry.installLocation) {
      throw new PluginGitUrlError('MARKETPLACE_PATH_UNSAFE', 400, '已注册市场目录路径异常，已拒绝复用');
    }
    let realBase;
    let realInstall;
    try {
      realBase = await realpath(baseDir);
      realInstall = await realpath(entry.installLocation);
    } catch {
      throw new PluginGitUrlError('MARKETPLACE_PATH_UNSAFE', 400, '已注册市场目录路径校验失败，已拒绝复用');
    }
    if (!isStrictlyInsideDir(realBase, realInstall)) {
      throw new PluginGitUrlError('MARKETPLACE_PATH_UNSAFE', 400, '已注册市场目录越出配置目录边界，已拒绝复用');
    }
    const manifestPath = join(realInstall, '.claude-plugin', 'marketplace.json');
    let realManifest;
    try {
      realManifest = await realpath(manifestPath);
    } catch {
      continue;
    }
    if (!isStrictlyInsideDir(realInstall, realManifest)) {
      throw new PluginGitUrlError('MARKETPLACE_PATH_UNSAFE', 400, '已注册市场清单符号链接越界，已拒绝复用');
    }
    return mktName;
  }
  return null;
}

// POST /api/plugins/git/inspect — 纯校验与规范化（零副作用，不启动外部命令、不发起克隆）
router.post('/plugins/git/inspect', async (req, res) => {
  try {
    const parsed = await assertSafePluginGitUrl(req.body?.url);
    return res.json({
      ok: true,
      protocol: parsed.protocol,
      host: parsed.host,
      repoPath: parsed.repoPath,
      normalizedUrl: parsed.normalizedUrl,
      ref: parsed.ref,
      canonicalSpec: parsed.canonicalSpec,
      fakeIpDetected: parsed.fakeIpDetected,
    });
  } catch (err) {
    if (err instanceof PluginGitUrlError) {
      return sendGitPluginError(res, err.status, err.code, err.message);
    }
    return sendGitPluginError(res, 400, 'INVALID_GIT_URL', err?.message || '仓库地址校验失败');
  }
});

// POST /api/plugins/install-git — 两步安全 Git URL 直装（强制 confirmedSpec、-- 分隔、禁 -y、双 realpath 门）
router.post('/plugins/install-git', async (req, res) => {
  try {
    // 1. 实时二次规范化与双栈 DNS SSRF 校验
    const parsed = await assertSafePluginGitUrl(req.body?.url);

    // 2. confirmedSpec 必填且与实时规范化结果逐字一致
    const confirmedSpec = req.body?.confirmedSpec;
    if (typeof confirmedSpec !== 'string' || !confirmedSpec || confirmedSpec !== parsed.canonicalSpec) {
      return sendGitPluginError(
        res,
        400,
        'CONFIRM_MISMATCH',
        '确认地址与当前规范化仓库地址不一致，请重新核对确认后再安装',
      );
    }

    // 3. 可选 pluginName 严格白名单校验
    const hasPluginName = req.body?.pluginName !== undefined && req.body?.pluginName !== null && req.body?.pluginName !== '';
    let requestedPluginName = null;
    if (hasPluginName) {
      if (typeof req.body.pluginName !== 'string' || !isStrictPluginIdentifier(req.body.pluginName)) {
        return sendGitPluginError(res, 400, 'INVALID_PLUGIN_NAME', '插件名称不合法');
      }
      requestedPluginName = req.body.pluginName;
    }

    // 3.5. 在启动任何外部子进程前强制校验 CLAUDE_CONFIG_DIR 安全性（防不安全路径触发无谓克隆）
    const cfgCheck = cliConfigDir(process.env, homedir());
    if (cfgCheck.unsafe) {
      return sendGitPluginError(res, 400, 'MARKETPLACE_PATH_UNSAFE', 'CLAUDE_CONFIG_DIR 配置路径不安全，已拒绝安装');
    }

    // 4. 构建安全子进程环境：固定 GIT_TERMINAL_PROMPT=0；SSH 绝不注入 HTTP 代理
    let childEnv;
    if (parsed.protocol === 'https') {
      try {
        childEnv = { ...(await marketplaceProxyEnv()), GIT_TERMINAL_PROMPT: '0' };
      } catch (err) {
        const pe = proxyPreflightError(err);
        return sendGitPluginError(res, 500, pe.details.code, pe.details.message, pe.details);
      }
    } else {
      childEnv = { ...pluginEnvWithoutProxy(), GIT_TERMINAL_PROMPT: '0' };
    }

    // 5. 多插件二次提交携带 pluginName 时，同源且路径合法的已注册市场跳过重复克隆
    let marketplace = null;
    if (requestedPluginName) {
      marketplace = await findReusableMarketplaceForSpec(parsed);
    }

    // 6. 执行 `claude plugin marketplace add --json -- <canonicalSpec>`（严禁传 -y）
    if (!marketplace) {
      const addRes = await runGitPluginCli(
        'marketplace-add',
        ['plugin', 'marketplace', 'add', '--json', '--', parsed.canonicalSpec],
        { run: runClaude, env: childEnv },
      );
      const addJson = parsePluginCliJson(addRes.stdout, addRes.stderr);
      const addCombined = `${addRes.stdout}\n${addRes.stderr}`;
      // 先于 !addRes.ok 检查需人工审批的命令源（防 exit 0 + shownCommand 漏拦）
      if (isPluginCommandConfirmationRequired(addJson, addCombined)) {
        return sendGitPluginError(
          res,
          409,
          'PLUGIN_COMMAND_CONFIRM_REQUIRED',
          '该仓库市场包含需人工审批的本地命令或脚本，已基于安全策略拦截（请在终端核验后手动安装）',
        );
      }
      const addHasFailureCode = typeof addJson?.failureCode === 'string' && addJson.failureCode.trim().length > 0;
      const addOutcomeNotOk = typeof addJson?.outcome === 'string'
        && addJson.outcome.trim().length > 0
        && !/^(?:ok|success|succeeded|added|already_added|already_exists)$/i.test(addJson.outcome.trim());
      if (!addRes.ok || addHasFailureCode || addOutcomeNotOk) {
        const plainAdd = stripPluginAnsi(addCombined);
        if (addJson?.failureCode === 'manifest_missing'
          || /manifest_missing|marketplace\.json.*not found|missing.*\.claude-plugin\/marketplace\.json/i.test(plainAdd)) {
          return sendGitPluginError(
            res,
            400,
            'MARKETPLACE_MANIFEST_MISSING',
            '该仓库缺少 .claude-plugin/marketplace.json 市场清单，暂不支持裸单插件仓库',
          );
        }
        if (addJson?.failureCode === 'declared'
          || addJson?.failureCode === 'source_conflict'
          || addJson?.failureCode === 'marketplace_source_conflict'
          || /already (?:declared|registered|installed|exists|added) with (?:a )?different|different source|source conflict/i.test(plainAdd)) {
          return sendGitPluginError(
            res,
            409,
            'MARKETPLACE_SOURCE_CONFLICT',
            '同名插件市场已以其他仓库地址或分支注册，请先处理冲突后再安装',
          );
        }
        const detail = addRes.cliError?.details || pluginCliError('marketplace-add', addRes.error || new Error(addJson?.message || '添加市场失败')).details;
        const timedOut = detail?.code === 'CLI_TIMEOUT';
        return sendGitPluginError(
          res,
          timedOut ? 504 : 500,
          timedOut ? 'CLI_TIMEOUT' : 'CLI_EXIT_NONZERO',
          addJson?.message || detail?.message || '添加 Git 仓库市场失败',
          detail,
        );
      }
      const extracted = typeof addJson?.marketplace === 'string' && addJson.marketplace
        ? addJson.marketplace
        : (typeof addJson?.name === 'string' ? addJson.name : '');
      if (!isStrictPluginIdentifier(extracted)) {
        return sendGitPluginError(res, 400, 'MARKETPLACE_MANIFEST_INVALID', '无法从市场返回结果中识别合法的市场名称');
      }
      marketplace = extracted;
    }

    // 7. 安全读取仓库市场清单（双 realpath + 1MB + 200 条上限，绝不回退执行 list --available）
    const plugins = await readMarketplacePluginsSafely(marketplace);
    if (!requestedPluginName && plugins.length === 0) {
      return sendGitPluginError(res, 400, 'MARKETPLACE_EMPTY', '该仓库市场清单中不包含可安装的合法插件');
    }
    if (!requestedPluginName && plugins.length >= 2) {
      invalidateMcpListCache();
      return res.json({
        ok: true,
        status: 'select_plugin',
        marketplace,
        normalizedUrl: parsed.normalizedUrl,
        ref: parsed.ref,
        canonicalSpec: parsed.canonicalSpec,
        fakeIpDetected: parsed.fakeIpDetected,
        plugins,
      });
    }

    const targetName = requestedPluginName || plugins[0].name;
    if (!isStrictPluginIdentifier(targetName) || !plugins.some((p) => p.name === targetName)) {
      return sendGitPluginError(res, 404, 'PLUGIN_NOT_FOUND_IN_REPO', `仓库市场「${marketplace}」中未找到插件「${targetName}」`);
    }

    // 8. 执行 `claude plugin install --json -- <targetName>@<marketplace>`（严禁传 -y/--yes/--accept-command）
    const fullTarget = `${targetName}@${marketplace}`;
    const installRes = await runGitPluginCli(
      'plugin-install',
      ['plugin', 'install', '--json', '--', fullTarget],
      { run: runClaude, env: childEnv },
    );
    const installJson = parsePluginCliJson(installRes.stdout, installRes.stderr);
    const installCombined = `${installRes.stdout}\n${installRes.stderr}`;
    // 先于 !installRes.ok 检查需人工审批的命令源（防 exit 0 + shownCommand 误报 installed）
    if (isPluginCommandConfirmationRequired(installJson, installCombined)) {
      return sendGitPluginError(
        res,
        409,
        'PLUGIN_COMMAND_CONFIRM_REQUIRED',
        '该插件需在本地执行未经审批的安装命令或脚本，已基于安全策略拦截（请在终端核验后手动安装）',
      );
    }
    const installMissingJson = installJson === null;
    const installHasFailureCode = typeof installJson?.failureCode === 'string' && installJson.failureCode.trim().length > 0;
    const installOutcomeOk = typeof installJson?.outcome === 'string'
      && /^(?:ok|success|succeeded|installed|already_installed)$/i.test(installJson.outcome.trim());
    if (!installRes.ok || installMissingJson || installHasFailureCode || !installOutcomeOk) {
      const detail = installRes.cliError?.details || pluginCliError('plugin-install', installRes.error || new Error(installJson?.message || '安装插件失败（CLI 未返回有效结果）')).details;
      const timedOut = detail?.code === 'CLI_TIMEOUT';
      return sendGitPluginError(
        res,
        timedOut ? 504 : 500,
        timedOut ? 'CLI_TIMEOUT' : 'CLI_EXIT_NONZERO',
        installJson?.message || detail?.message || '安装插件失败',
        detail,
      );
    }

    const reload = await finalizePluginMutation('install-git');
    return res.json({
      ok: true,
      status: 'installed',
      name: targetName,
      plugin: fullTarget,
      marketplace,
      normalizedUrl: parsed.normalizedUrl,
      ref: parsed.ref,
      reload,
    });
  } catch (err) {
    if (err instanceof PluginGitUrlError) {
      return sendGitPluginError(res, err.status, err.code, err.message);
    }
    const detail = err instanceof PluginCliError ? err.details : null;
    const timedOut = detail?.code === 'CLI_TIMEOUT';
    return sendGitPluginError(
      res,
      timedOut ? 504 : 500,
      timedOut ? 'CLI_TIMEOUT' : (detail?.code || 'CLI_EXIT_NONZERO'),
      detail?.message || err?.message || 'Git 仓库插件安装失败',
      detail,
    );
  }
});

// POST /api/plugins/reload — 手动触发常驻会话安全热重载（可选 { sessionId }）
router.post('/plugins/reload', async (req, res) => {
  try {
    const rawSid = req.body?.sessionId;
    let targetSid = null;
    if (rawSid !== undefined && rawSid !== null) {
      if (typeof rawSid !== 'string' || !isSessionIdShape(rawSid)) {
        return sendGitPluginError(res, 400, 'INVALID_SESSION_ID', 'sessionId 格式不合法');
      }
      targetSid = rawSid;
    }
    if (!targetSid) {
      await invalidatePluginCache();
    } else {
      invalidateMcpListCache();
      invalidateCatalog();
    }
    const reload = await reloadLiveSessionsPlugins({ sessionId: targetSid, reason: 'manual' });
    notifyPluginsChanged({ reason: 'manual', reload });
    return res.json({ ok: true, reload });
  } catch (err) {
    return sendGitPluginError(res, 500, 'PLUGIN_RELOAD_FAILED', err?.message || '热重载插件失败');
  }
});

// GET /api/plugins/:name/contents — r229(方案 1.9、接口 2.4):插件内容改读 `claude plugin details -- <名字>`
// (不经 shell、Windows 上也不经 cmd.exe;名字白名单首字符必须是字母或数字)。技能与命令都在 skills 里,commands 恒为空数组。
// 出错:{ error, code },400 名字不合规 / 404 插件未安装 / 429 / 502 / 503 / 504(接口第三节)。
router.get('/plugins/:name/contents', async (req, res) => {
  try {
    res.json(await readPluginDetails(req.params.name));
  } catch (err) { sendCatalogError(res, err); }
});

// POST /api/mcp/preview-tools — **添加前**按表单草稿配置连 server 预览工具清单(不落任何配置)。
// r360: 公网受限双检 403；复用 normalizeMcpFormInput(requireName:false) 同源校验与 Windows 原生解析/防注入；
// 全链路 <= 50s 总 deadline + buildMcpNetworkEnv(mergeExtraEnv:true) + 阶段 2 国内镜像回退。
router.post('/mcp/preview-tools', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '该功能仅限电脑本机操作，公网受限访问已拦截',
    });
  }
  try {
    const b = req.body || {};
    if ((b.transport || 'stdio') !== 'stdio') {
      return res.json({ tools: null, note: '仅 stdio 类型支持查看工具清单;HTTP/SSE server 请在其平台侧管理。', viaMirror: false });
    }
    const norm = await normalizeMcpFormInput({ ...b, transport: 'stdio', templateId: undefined }, [], { requireName: false });
    const deadline = Date.now() + MCP_PING_TOTAL_BUDGET_MS;
    const remMs = () => Math.max(0, deadline - Date.now());
    const net1 = await buildMcpNetworkEnv({
      baseEnv: process.env,
      extraEnv: norm.env,
      mergeExtraEnv: true,
      command: norm.command,
      args: norm.args,
    });
    const allSecrets = [
      ...collectMcpSecrets({ env: norm.env }),
      ...net1.proxySecrets,
    ];
    const canMirrorRetry = net1.canMirrorFallback;
    const phase1Ms = canMirrorRetry
      ? Math.min(18_000, Math.max(1_000, remMs()))
      : Math.min(38_000, Math.max(1_000, remMs() - 1_000));
    const r1 = await listToolsFromCfg({ command: norm.command, args: norm.args, env: norm.env }, phase1Ms, net1.env);
    if (Array.isArray(r1.tools)) {
      return res.json({ tools: r1.tools, note: redactSecretValues(r1.note || '', allSecrets), viaMirror: false });
    }
    const failText = `${r1.note || ''}\n${r1.stderr || ''}`;
    if (canMirrorRetry && classifyMcpFailure(failText) === 'network_or_registry' && remMs() >= 8_000) {
      const net2 = await buildMcpNetworkEnv({
        baseEnv: process.env,
        extraEnv: norm.env,
        mergeExtraEnv: true,
        command: norm.command,
        args: norm.args,
        mirrorProfile: 'cn',
      });
      allSecrets.push(...net2.proxySecrets);
      if (net2.mirrorApplied && remMs() >= 2_000) {
        const phase2Ms = Math.min(38_000, Math.max(1_000, remMs() - 1_000));
        const r2 = await listToolsFromCfg({ command: norm.command, args: norm.args, env: norm.env }, phase2Ms, net2.env);
        if (Array.isArray(r2.tools)) {
          return res.json({ tools: r2.tools, note: redactSecretValues(r2.note || '', allSecrets), viaMirror: true });
        }
        return res.json({
          tools: null,
          note: redactSecretValues(r2.note || r1.note || '', allSecrets),
          viaMirror: false,
        });
      }
    }
    return res.json({
      tools: null,
      note: redactSecretValues(r1.note || '', allSecrets),
      viaMirror: false,
    });
  } catch (e) {
    if (e?.status === 400) {
      return res.status(400).json({ error: e.message });
    }
    const secrets = [
      ...collectMcpSecrets({ env: req.body?.env }),
      ...extractProxySecretsFromEnv(process.env, req.body?.env),
    ];
    return res.status(e?.status || 500).json({ error: redactSecretValues(e?.message || '预览工具清单失败', secrets) });
  }
});

// GET /api/mcp/registry-search?q=<关键词>&cursor=<游标> — 搜索/浏览官方 MCP 注册表,
// 返回可预填添加表单的条目。CLI 无对应命令(见 services/mcp-registry.js 头注),直调注册表 HTTP API。
// r73:空关键词 = **浏览注册表首页**(此前直接回空列表 = 只能搜不能逛),cursor 透传上游浅翻,
// 响应多带 nextCursor(''=没有下一页)。带词无 cursor 走既有搜索路径,响应形状不变。
// 上游失败 502 + 可读 message(前端提示"网络不可达,可重试"、保留已加载条目),不静默回空列表。
router.get('/mcp/registry-search', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({
      ok: false,
      code: 'LOCAL_ONLY',
      error: '该功能仅限电脑本机操作，公网受限访问已拦截',
    });
  }
  try {
    const q = String(req.query.q || '').trim();
    const cursor = String(req.query.cursor || '').trim();
    const force = typeof req.query?.fresh === 'string' && req.query.fresh === '1';
    if (q && !cursor) return res.json({ items: await searchRegistry(q, { force }) });
    res.json(await browseRegistry({ q, cursor, force, useDiskCache: !q && !cursor }));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /api/mcp/:name/tools?cwd=&sessionId=&refresh=1 — r229(方案 1.4、1.8、接口 2.3):读命令行原生的工具清单
// (先借这个工作区的活会话,否则起工具清单进程、只放行这一个服务器)。enabled 按【响应时】的停用表给出,走缓存也一样。
// 连不上不是接口错误:200 + status:'failed' + 命令行给的原因原文。出错:{ error, code }(接口第三节)。
router.get('/mcp/:name/tools', async (req, res) => {
  try {
    const { name } = req.params;
    try {
      assertSafeName(name);
    } catch {
      throw new CatalogError('INVALID_INPUT', 'MCP 服务器名不合规');
    }
    // r249b(接口 3.2):已信任工作区里未批准、已拒绝的 .mcp.json 服务器不看工具清单(会起这台服务器或借会话连它);
    // 名单读不全时任何名字都不看
    const denied = await isMcpjsonNotApproved(req.query.cwd, name);
    if (denied) return res.status(409).json(notApprovedBody(denied));
    const r = await readMcpTools({
      cwd: req.query.cwd,
      sessionId: typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined,
      name,
      refresh: req.query.refresh === '1' || req.query.refresh === 'true',
    });
    if (Array.isArray(r.tools)) {
      // 停用表按服务器名查只认自有属性:名字是 __proto__、constructor 时取不到原型上的东西;值不是数组按空表
      const map = await readDisabledMcpTools();
      const list = Object.hasOwn(map, name) ? map[name] : null;
      const disabled = new Set(Array.isArray(list) ? list : []);
      r.tools = r.tools.map((t) => ({ ...t, enabled: !disabled.has(t.name) }));
    }
    if (isTunnelRestrictedRead(req)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.json(redactMcpPayloadForTunnel(r));
    }
    res.json(r);
  } catch (err) { sendCatalogError(res, err); }
});

// PUT /api/mcp/:name/tools { disabled: ["toolName", ...] } — 保存该 server 手动禁用的工具清单。
// 禁用即 chat.js 下一回合把 mcp__name__tool 加进 disallowedTools,模型看不到该工具。
router.put('/mcp/:name/tools', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作，公网受限访问已拦截' });
  }
  try {
    const { name } = req.params;
    assertSafeName(name);
    const disabled = Array.isArray(req.body?.disabled)
      ? req.body.disabled.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
      : [];
    const map = await readDisabledMcpTools();
    if (disabled.length) map[name] = [...new Set(disabled)]; else delete map[name];
    await writeDisabledMcpTools(map);
    res.json({ ok: true, name, disabled: map[name] || [] });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// GET /api/mcp-workspace?cwd=&sessionId= — r230(方案 1.4、接口 2.1):面板读这个工作区的 MCP 状态。停用名单一律读命令行配置,
// 连接状态借这个工作区的运行中会话(1.5 秒上限,取不到 live:false);不起任何命令行进程。cwd 门禁同工具清单路由(在取数层)。
// r249b(接口第 2 节):已信任时返回体另带 mcpjson:{ servers:[{name, state, via?}], unparsable:[文件真实路径], unreadable:[同], target,
// commands },target = 写入目标的位置名(local 或 root-local),面板据此判断决定是否来自写入目标以外;原有字段不变。r249-14:commands 为
// 名字 → { command?, args? }(就近 .mcp.json 定义里的命令信息,供批准行显示),servers 条目形状不变。未信任时沿用取数层给的
// mcpjson(state:untrusted)。判定只读文件、不起进程;出错时给空名单和空 commands 并记日志,不影响原有字段。
router.get('/mcp-workspace', async (req, res) => {
  try {
    const r = await readWorkspaceMcpState({
      cwd: req.query.cwd,
      sessionId: typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined,
    });
    if (r && r.workspaceTrusted !== false) {
      try {
        const st = await mcpjsonStatus(r.cwd);
        r.mcpjson = { servers: st.servers, unparsable: st.unparsable, unreadable: st.unreadable, target: st.target, commands: st.commands || {} };
      } catch (e) {
        console.warn(`[mcp-workspace] .mcp.json 批准状态读取失败 err=${e?.code || 'Error'}`);
        r.mcpjson = { servers: [], unparsable: [], unreadable: [], target: null, commands: {} };
      }
    }
    if (isTunnelRestrictedRead(req)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.json(redactMcpPayloadForTunnel(r));
    }
    res.json(r);
  } catch (err) { sendCatalogError(res, err); }
});

// PUT /api/mcp-workspace { cwd, sessionId?, name, enabled } — r230(方案 1.1、接口 2.2):在这个工作区停用 / 启用一个 MCP 服务器,
// 调命令行原生 toggleMcpServer,成败以回读命令行配置为准。名字放请求体(不经 URL 编码);入参校验与错误码在取数层。
// 成功后不动界面停用表、不 touch 全局换代戳、不清全局列表缓存(只作废这个工作区的工具清单缓存,取数层做)。
router.put('/mcp-workspace', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作，公网受限访问已拦截' });
  }
  try {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const field = (k) => (Object.hasOwn(body, k) ? body[k] : undefined);
    const sessionId = field('sessionId');
    // r249b(接口 3.2):启用未批准、已拒绝的 .mcp.json 服务器 → 409,不起进程、不改配置;名单读不全时启用任何名字都 409;停用照常
    const denied = field('enabled') === true && await isMcpjsonNotApproved(field('cwd'), field('name'));
    if (denied) return res.status(409).json(notApprovedBody(denied));
    res.json(await toggleMcpInWorkspace({
      cwd: field('cwd'),
      sessionId: typeof sessionId === 'string' ? sessionId : undefined,
      name: field('name'),
      enabled: field('enabled'),
    }));
  } catch (err) { sendCatalogError(res, err); }
});

// PUT /api/mcp-workspace/approval { cwd, name, decision:approve|reject|revoke } — r249b(接口 3.1):批准、拒绝或撤销工作区 .mcp.json
// 里的一台服务器。写根的 .claude/settings.local.json(根就是工作区时即工作区本地设置),只改两个列表键;成功 → { name, state, via? }。
// 校验、判定、写入与错误码都在 services/mcpjson-approval.js;失败 → { code, error, location? },未信任 → 第一段的统一 403 返回体。
router.put('/mcp-workspace/approval', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作，公网受限访问已拦截' });
  }
  try {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const field = (k) => (Object.hasOwn(body, k) ? body[k] : undefined);
    res.json(await decideMcpjson({ cwd: field('cwd'), name: field('name'), decision: field('decision') }));
  } catch (err) {
    if (err instanceof ApprovalError) return res.status(err.status).json(err.body);
    console.warn(`[mcp-approval] 未预期的错误 err=${err?.code || 'Error'}`);
    res.status(500).json({ code: 'WRITE_FAILED', error: '写入工作区本地设置失败,原文件未改动' });
  }
});

export default router;
