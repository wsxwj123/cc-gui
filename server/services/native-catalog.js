// 四个列表的原生读取 + MCP 服务器按工作区停用 / 启用。
// r229:扩展信息的四个列表改读命令行原生(方案 1.1–1.9、第 3 节错误契约;对外契约见 .devflow/r229-native-lists-接口.md)。
//   readCommands  斜杠命令:清单进程的命令 + 活会话进程里的 MCP 提示命令(只在带 sessionId、该会话进程在跑且工作区相同时)。
//   readAgents    子代理:清单进程的代理 + 个人目录文件(来源按 frontmatter 的 name 查表推导)。
//   readMcpTools  一个 MCP 服务器的工具清单:先借活会话的 mcpServerStatus(),否则起工具清单进程、只放行这一个服务器。
//   readPluginDetails  插件内容:`claude plugin details -- <名字>`,不经 shell、Windows 上也不经 cmd.exe。
//   toggleMcpInWorkspace  r230:MCP 服务器按工作区停用 / 启用。调命令行原生 toggleMcpServer(空闲的运行中会话,没有就起
//                         不加载任何 MCP 服务器的中和进程),成败以回读命令行配置为准;所有工作区共用一条写队列。
//   readWorkspaceMcpState r230:面板读这个工作区的停用名单(命令行配置)与连接状态(借运行中会话),不起进程。
// 清单进程 / 工具清单进程:开发包 query(),输入流一条消息都不推(不发对话请求、不花钱),persistSession:false(不写会话记录),
// 命令行层设置挡住钩子与「设置里写命令」的键(PROBE_SETTINGS),并固定会话记录保留天数(probeSettings);
// 读完即关,超时或出错后进程连同子进程一并结束。
// 不导入 chat.js(避免循环导入):活会话的查找由 chat.js 经 setLiveQueryLookup 注入。
// r249a:起命令行统一经 launch-gate(工作目录须已信任或属 CC-GUI 自有目录);别名沿用 sdkQuery,注入点不变。
import { query as sdkQueryRaw } from '@anthropic-ai/claude-agent-sdk';
import { cliQuery, notTrustedError } from './launch-gate.js';
// r249a:开发包会话经 cliQuery 把关;保留本文件对开发包的导入,单测替身照常生效。
const sdkQuery = (p) => cliQuery(p, sdkQueryRaw);
import { isWorkspaceTrusted } from './workspace-trust.js';
import { readMcpjsonList, mcpjsonLaunch, notApprovedBody } from './mcpjson-approval.js'; // r249b:工作区 .mcp.json 名单(逐级向上)与起进程时的拦截名单
import { execFile as nodeExecFile } from 'node:child_process';
import { promises as fsp, statSync } from 'node:fs';
import { prepareOwnEmptyDir } from '../utils/own-empty-dir.js';
import { homedir } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { cleanChildEnv } from '../utils/child-env.js';
import { resolveCatalogCli, getSdkCliVersion, resolveDeliveryModes } from '../utils/claude-resolver.js';
import { checkWorkspacePath, canonicalCwdWithin, isWindowsNetworkPath, realpathOutcome, REALPATH_TIMEOUT_MS } from '../utils/safe-path.js';
import { killTreeByPid } from '../utils/process-tree.js';
import { registerShutdownTask } from '../utils/shutdown.js';
import { readRegularFileCapped, MCP_JSON_MAX_BYTES, normalizeReadKey } from '../utils/read-capped.js';
import { processAlive, processStartTime } from './cli-session-registry.js';
import {
  buildCommandList, buildMcpCommandList, mergeAgentLists, agentInfoFromFile,
  parsePluginDetails, pluginDetailsArgs, isPluginNameOk, cleanText, cleanMultiline,
  parseMcpServerMessage,
} from './native-catalog-parse.js';

// 命令行层设置(优先级高于用户、工作区、本地三层)。disableAllHooks 挡住四层的会话开始 / 结束钩子(E10);
// apiKeyHelper 置空挡住工作区设置里的取密钥命令(E15);另三项是同类「设置里写命令、启动时执行」的键,机制相同、未逐个实测。
// 管理员级钩子 disableAllHooks 挡不住(开发包说明,方案 F7),接受。命令行今后新增的同类键不在名单里,升级时复核。
export const PROBE_SETTINGS = Object.freeze({
  disableAllHooks: true, apiKeyHelper: '', awsAuthRefresh: '', awsCredentialExport: '', otelHeadersHelper: '',
});

// 会话记录保留天数(安全审计修复一)。命令行层的 cleanupPeriodDays 压得过工作区设置;不固定的话,工作区写 1 天、
// 读清单的进程活过约 9 秒,命令行的后台清理就按 1 天删掉家目录下所有工作区的旧会话记录。
export const CLEANUP_DAYS_DEFAULT = 30; // 命令行默认值
export const CLEANUP_DAYS_MAX = 36500; // 实测:这个值下清理照跑,一份记录都不删
/**
 * 个人设置文件的文本 → 读清单的进程用的 cleanupPeriodDays。
 * 是 ≥1 的整数 → 用它(大于 36500 按 36500);没写这个键 → 30;写了别的值、解析不了、顶层不是对象 → 36500(宁可不删)。
 * 返回值永远是 1–36500 的整数:实测命令行层设置里这个键不合法(0、字符串)时,命令行丢掉整份命令行层设置,关钩子随之失效。
 */
export function cleanupDaysFromText(text) {
  let j;
  try { j = JSON.parse(text); } catch { return CLEANUP_DAYS_MAX; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return CLEANUP_DAYS_MAX;
  if (!Object.prototype.hasOwnProperty.call(j, 'cleanupPeriodDays')) return CLEANUP_DAYS_DEFAULT;
  const v = j.cleanupPeriodDays;
  if (!Number.isInteger(v) || v < 1) return CLEANUP_DAYS_MAX;
  return Math.min(v, CLEANUP_DAYS_MAX);
}

/**
 * 命令行的配置目录(r230 方案 1.6)。E5 实测:带 CLAUDE_CONFIG_DIR 时,命令行的个人设置、插件登记、会话记录与
 * .claude.json 都在该目录下,家目录的 ~/.claude 一概不碰;取数层算错目录,就会按另一份设置的保留天数清理记录(R229-10)。
 * env 传子进程环境(取数层一律用 d.env(),与命令行进程拿到的是同一份)。
 *   非空绝对路径 → { dir, settingsFile: <dir>/settings.json, globalConfigFile: <dir>/.claude.json };
 *   非空相对路径 → { unsafe: true }:命令行按哪个目录解释未实测,调用方按读不出处理(清理天数 36500 等);
 *   没有或为空   → { dir: <home>/.claude, settingsFile: <home>/.claude/settings.json, globalConfigFile: <home>/.claude.json }。
 * 绝对路径按本平台判断(path.isAbsolute,Windows 上认盘符路径与 UNC 路径)。
 */
export function cliConfigDir(env, home) {
  const raw = env && typeof env === 'object' ? env.CLAUDE_CONFIG_DIR : undefined;
  if (typeof raw === 'string' && raw !== '') {
    if (!path.isAbsolute(raw)) return { unsafe: true };
    return { dir: raw, settingsFile: path.join(raw, 'settings.json'), globalConfigFile: path.join(raw, '.claude.json') };
  }
  const dir = path.join(home, '.claude');
  return { dir, settingsFile: path.join(dir, 'settings.json'), globalConfigFile: path.join(home, '.claude.json') };
}

/**
 * 平台感知路径比较(r262 / R229-7):
 * win32 下统一将 '/' 规范化为 '\\',经 path.win32.resolve 去除非根目录尾斜杠后转小写比较;
 * POSIX 下经 path.posix.resolve 精确大小写比较。
 */
export function sameCatalogPath(a, b, platform = process.platform) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  if (platform === 'win32') {
    const norm = (p) => {
      const r = path.win32.resolve(p.replace(/\//g, '\\'));
      const root = path.win32.parse(r).root;
      return (r.length > root.length ? r.replace(/\\+$/, '') : r).toLowerCase();
    };
    return norm(a) === norm(b);
  }
  return path.posix.resolve(a) === path.posix.resolve(b);
}

const HTTP_STATUS = Object.freeze({
  INVALID_INPUT: 400, CLI_UNAVAILABLE: 503, CLI_TOO_OLD: 503, CLI_TIMEOUT: 504, PROBE_CLOSED: 503,
  BUSY: 429, MCP_NOT_FOUND: 404, PLUGIN_NOT_FOUND: 404, CLI_FAILED: 502,
  MCP_NAME_UNSUPPORTED: 409, STORE_UNREADABLE: 503, NEEDS_SESSION: 409, MCP_NOT_APPROVED: 409,
});
const MESSAGES = Object.freeze({
  INVALID_INPUT: '输入不合规',
  CLI_UNAVAILABLE: '找不到可用的 Claude Code 命令行,或命令行没有完成启动',
  CLI_TOO_OLD: 'Claude Code 命令行版本过旧,不支持读取这项信息;升级命令行后重试',
  CLI_TIMEOUT: '读取超时',
  PROBE_CLOSED: '命令行进程在读取完成前退出',
  BUSY: '同时进行的读取过多;稍后重试',
  MCP_NOT_FOUND: '命令行的配置里没有这个 MCP 服务器',
  PLUGIN_NOT_FOUND: '插件未安装',
  CLI_FAILED: '命令行执行失败',
  MCP_NAME_UNSUPPORTED: '这个服务器的名字含命令行放行名单不接受的字符,配置文件里也没有它的启动命令;在这个工作区发一条消息后再查看',
  STORE_UNREADABLE: '读不出命令行配置,无法确认这个工作区的停用状态',
});
// r230 接口 2.3:名字不合命令行放行名单、又没有可借用的会话时,三种情形各一条文案(乙即 MESSAGES 里的默认文案)
const NAME_UNSUPPORTED = Object.freeze({
  remote: '这个服务器的名字含命令行放行名单不接受的字符(只允许字母、数字、连字符、下划线),它是 http / sse 服务器,无法单独拉起;在这个工作区发一条消息后再查看',
  noCommand: MESSAGES.MCP_NAME_UNSUPPORTED,
  notListed: '按启动命令单独拉起这个服务器没有成功;在这个工作区发一条消息后再查看',
});
// 命令行放行名单(allowedMcpServers 的 serverName)接受的名字;不合的按启动命令放行(E4)
const ALLOW_NAME_RE = /^[A-Za-z0-9_-]+$/;
// r230 接口 2.2:按工作区停用 / 启用的服务器名规则,与 routes/mcp.js 的 NAME_RE 相同(1–128 个字符;空格是账号连接器名字里有的)
const TOGGLE_NAME_RE = /^[A-Za-z0-9_.:@/ -]{1,128}$/;
// r230 接口 2.2 的错误文案(超时文案按时限算,见 toggleTimeoutError;找不到命令行等沿用 MESSAGES)
const TOGGLE_MSG = Object.freeze({
  notFound: '这个工作区的命令行配置里没有这个 MCP 服务器;账号连接器带的服务器要在这个工作区有空闲的运行中会话时才能停用或启用',
  pluginNotFound: '这个工作区的运行中会话里没有这个插件服务器;插件可能已停用或卸载',
  needsSession: '插件带的服务器要在这个工作区有运行中的会话时才能停用或启用;先在这个工作区发一条消息再试',
  sessionsBusy: '这个工作区的会话正在回复;插件带的服务器要等回复结束后才能停用或启用',
  busy: '同时进行的停用或启用过多;稍后重试',
  exited: '命令行进程在操作完成前退出,这个工作区的设置没有改',
  unchanged: '命令行报告已完成,但读到的命令行配置没有变化;状态以重新读取为准',
});
// 命令行对不认识的服务器名回的报错(E1:`Server not found: <名字>`)
const SERVER_NOT_FOUND_RE = /server not found/i;
// 面板读状态时取会话给的这几种连接状态,其余按 unknown
const LIVE_STATUSES = new Set(['connected', 'failed', 'needs-auth', 'pending', 'disabled']);
// 第 3 节表第 2–6 行:有旧值时改回旧值 + stale + error
const STALE_OK = new Set(['CLI_UNAVAILABLE', 'CLI_TOO_OLD', 'CLI_TIMEOUT', 'PROBE_CLOSED', 'BUSY', 'CLI_FAILED']);
const FAILED_NO_REASON = '连接失败,命令行没有给出原因';
const TIMEOUT = Symbol('timeout');
// 命令行配置 .claude.json 的读取上限(工作区 .mcp.json 的上限见 read-capped.js);超过按读不出
const CLI_CONFIG_MAX_BYTES = 64 * 1024 * 1024;
const NEVER = new Promise(() => {});
const KEY_SEP = String.fromCharCode(0);
const NEUTRAL_KEY = `${KEY_SEP}neutral`;
const CATALOG_KEYS_MAX = 50;
const TOOLS_KEYS_MAX = 200;
const PLUGIN_KEYS_MAX = 100;
const FP_FILES_MAX = 2000;
const AGENT_FILES_MAX = 500;
const AGENT_HEAD_BYTES = 64 * 1024;
const WIN_RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const PID_REUSE_SLACK_MS = 2000;

export class CatalogError extends Error {
  constructor(code, message) {
    super(message || MESSAGES[code] || String(code));
    this.code = code;
    this.status = HTTP_STATUS[code] || 500;
  }
}

/** 非 CatalogError(本模块的缺陷或意外异常)记一行日志后按命令行不可用处理,不让接口 500。 */
function asCatalogError(err) {
  if (err instanceof CatalogError) return err;
  console.error('[native-catalog] 意外错误:', err?.message || err);
  return new CatalogError('CLI_UNAVAILABLE');
}
const nativeError = (err) => { const e = asCatalogError(err); return { code: e.code, message: e.message }; };
const nativeOf = (origin, stale, error, at) => ({ origin, stale: !!stale, error: error || null, at });

function raceTimeout(promise, ms) {
  let timer;
  const t = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), Math.max(0, ms)); });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** 并发上限 + 排队上限。排队计入调用方的总时限(到时 CLI_TIMEOUT);排队已满 → BUSY。release 幂等。 */
function makeLimiter(max, queueMax, now) {
  let running = 0;
  const waiters = [];
  const grant = () => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      running -= 1;
      while (waiters.length) {
        const w = waiters.shift();
        if (w.settled) continue;
        w.settled = true;
        clearTimeout(w.timer);
        running += 1;
        w.resolve(grant());
        return;
      }
    };
  };
  return {
    acquire(deadline) {
      if (running < max) { running += 1; return Promise.resolve(grant()); }
      if (waiters.length >= queueMax) return Promise.reject(new CatalogError('BUSY'));
      return new Promise((resolve, reject) => {
        const w = { resolve, settled: false, timer: null };
        w.timer = setTimeout(() => {
          if (w.settled) return;
          w.settled = true;
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          reject(new CatalogError('CLI_TIMEOUT'));
        }, Math.max(0, deadline - now()));
        waiters.push(w);
      });
    },
    stats: () => ({ running, queued: waiters.length }),
  };
}

function setBounded(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

const currentUid = () => (typeof process.getuid === 'function' ? process.getuid() : null);

/**
 * 借用会话进程的判断(安全审计修复四;r230 方案 1.9 起返回数组。chat.js 注入的 list 调用它,所有借用都经过这里)。
 * slots:活会话进程表的条目 { sessionId, cwd, query }(可以是迭代器);usable(slot) 判能否借用;canonical(p) 规范化工作区路径。
 * 返回这个工作区里可借用的进程(条目原样),会话号匹配的排在前面,其余按原顺序:
 * - 请求不带工作区、进程没有工作区、工作区规范化后与请求不同、不可借用的,都不取:前端可能传来别的工作区的会话号,
 *   借来的结果却按请求的工作区缓存。
 * - 读命令清单只借会话号自己的进程(取数层看第一个的会话号,对不上就不借);读工具清单取第一个(同一工作区读同一组 MCP 配置)。
 */
export function pickLiveQueries(slots, { sessionId, cwd } = {}, { usable, canonical }) {
  if (typeof cwd !== 'string' || !cwd) return [];
  const want = canonical(cwd);
  if (!want) return [];
  const matched = [];
  const rest = [];
  for (const slot of slots) {
    if (!slot || !usable(slot) || typeof slot.cwd !== 'string' || slot.cwd === '' || canonical(slot.cwd) !== want) continue;
    (sessionId && slot.sessionId === sessionId ? matched : rest).push(slot);
  }
  return [...matched, ...rest];
}

/**
 * 中立目录(没有可用工作区时清单进程的 cwd):本应用自己的目录 ~/.claude-gui 下,只给本人用(0700)。
 * 每次起进程前校验:是目录、不是链接、属主是当前用户(Windows 跳过属主与权限位);不合格报 CLI_UNAVAILABLE,不换别的目录。
 * 以前放系统临时目录下的固定名字:Linux 上 /tmp 多人共用,别的本机用户可以预置 .claude/settings.json(AUTO-SECURITY-1 第 2 条)。
 */
export function prepareNeutralDir(home, { platform = process.platform, getuid = currentUid } = {}) {
  // r249a:建与校验挪到 utils/own-empty-dir.js(不经统一入口的小模块,起 --version 等的底层模块直接用它);这里只把错误换成清单的码。
  try { return prepareOwnEmptyDir(home, { platform, getuid }); } catch {
    throw new CatalogError('CLI_UNAVAILABLE', '中立目录不可用:它必须是当前用户自己的目录,不能是链接');
  }
}

async function readHead(file, bytes) {
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString('utf-8');
  } finally { await fh.close(); }
}

async function direntKind(dir, ent) {
  if (!ent.isSymbolicLink()) return { isDir: ent.isDirectory(), isFile: ent.isFile() };
  try { const s = await fsp.stat(path.join(dir, ent.name)); return { isDir: s.isDirectory(), isFile: s.isFile() }; }
  catch { return { isDir: false, isFile: false }; }
}

/**
 * 实例级在途文件读取合并器(r256 / R230-8):包装底层 readFile(约定返回 UTF-8 字符串,亦兼容 Buffer 长度校验),
 * 同一路径在途读取合并为 1 次,settle 立即移出(绝不缓存);校验 maxBytes 防 NaN/非法值退化为不限量;
 * 兜底路径按复合键 `${key}\0cap:${wantLimit}` 合并同上限读取,防并发集体穿透。
 */
export function createCoalescedReader(readFile, getPlatform = () => process.platform) {
  const inflightReads = new Map(); // 词法归一路径(或兜底键) → { promise, limit, maxFiniteWanted }
  const startEntry = (mapKey, file, callLimit) => {
    const callMaxBytes = Number.isFinite(callLimit) ? callLimit : undefined;
    let resolveRaw;
    let rejectRaw;
    const raw = new Promise((res, rej) => { resolveRaw = res; rejectRaw = rej; });
    const entry = {
      promise: raw,
      limit: callLimit,
      maxFiniteWanted: Number.isFinite(callLimit) ? callLimit : -1,
    };
    const cleanup = () => { if (inflightReads.get(mapKey) === entry) inflightReads.delete(mapKey); };
    raw.then(cleanup, cleanup);
    inflightReads.set(mapKey, entry);
    let callRes;
    try {
      callRes = readFile(file, callMaxBytes);
    } catch (err) {
      cleanup();
      rejectRaw(err);
      throw err; // 同步抛错不残留在途表
    }
    Promise.resolve(callRes).then(resolveRaw, rejectRaw);
    return entry;
  };
  const readWithFallbackKey = async (fallbackKey, file, wantLimit) => {
    let entry = inflightReads.get(fallbackKey);
    if (!entry) entry = startEntry(fallbackKey, file, wantLimit);
    return await entry.promise;
  };
  return async function readFileCoalesced(file, maxBytes) {
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
      throw new TypeError('maxBytes 必须是非负整数');
    }
    const key = normalizeReadKey(file, getPlatform());
    if (key === null) return await readFile(file, maxBytes);
    const wantLimit = maxBytes === undefined ? Infinity : maxBytes;
    const fallbackKey = `${key}\0cap:${wantLimit}`;
    let failedLimit = -1;
    let retries = 0;
    let targetLimit = wantLimit;
    for (;;) {
      if (retries >= 2) return await readWithFallbackKey(fallbackKey, file, wantLimit);
      let entry = inflightReads.get(key);
      if (entry) {
        if (retries > 0 && entry.limit <= failedLimit) {
          return await readWithFallbackKey(fallbackKey, file, wantLimit);
        }
        if (Number.isFinite(wantLimit) && wantLimit > entry.maxFiniteWanted) {
          entry.maxFiniteWanted = wantLimit;
        }
      } else {
        entry = startEntry(key, file, targetLimit);
      }
      try {
        const text = await entry.promise;
        const byteLen = typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : (Buffer.isBuffer(text) ? text.length : -1);
        if (wantLimit < entry.limit && byteLen > wantLimit) {
          throw Object.assign(new Error('文件超过读取上限'), { code: 'EFBIG' });
        }
        return text;
      } catch (err) {
        if (err?.code === 'EFBIG' && wantLimit > entry.limit) {
          failedLimit = Math.max(failedLimit, entry.limit);
          targetLimit = Number.isFinite(wantLimit) ? Math.max(wantLimit, entry.maxFiniteWanted) : Infinity;
          retries += 1;
          continue;
        }
        throw err;
      }
    }
  };
}

/**
 * 取数层实例。overrides 只为单测注入(开发包 query、execFile、命令行路径、家目录、时钟与各项时限);生产用下方的默认实例。
 */
export function createNativeCatalog(overrides = {}) {
  const d = {
    query: sdkQuery,
    isTrusted: isWorkspaceTrusted, // r249a:工作区是否已信任(未信任时清单进程改在中立目录起、只读个人这一层)
    mcpjsonLaunch, // r249b:工作区 .mcp.json 的拦截名单与「名单读不全」(工具清单进程用;单测注入替身,免得起信任探测)
    execFile: nodeExecFile,
    resolveCli: resolveCatalogCli,
    getCliVersion: getSdkCliVersion,
    resolveWorkspace: (raw) => checkWorkspacePath(raw, { label: 'cwd' }), // 返回门禁对象(r243)
    env: cleanChildEnv,
    home: homedir,
    // 给了 maxBytes(工作区 .mcp.json、命令行配置 .claude.json、个人设置 settings.json)→ 非阻塞打开、只读普通文件、限量;未传 maxBytes 时整份读
    readFile: (file, maxBytes) => (maxBytes === undefined ? fsp.readFile(file, 'utf-8') : readRegularFileCapped(file, maxBytes)),
    neutralDir: () => prepareNeutralDir(d.home(), { platform: d.platform }),
    now: Date.now,
    platform: process.platform,
    killTree: killTreeByPid,
    alive: processAlive,
    startTimeOf: processStartTime,
    winRetryDelaysMs: [30, 80],
    catalogTimeoutMs: 8000,
    staleWaitMs: 3000,
    catalogTtlMs: 10 * 60 * 1000,
    toolsTimeoutMs: 15000,
    toolsTtlMs: 30 * 1000,
    pluginTimeoutMs: 10000,
    pluginTtlMs: 10 * 60 * 1000,
    pollMs: 300,
    notFoundGraceMs: 1500,
    closeGraceMs: 2000,
    sessionCommandsTimeoutMs: 1500,
    catalogMax: 3,
    toolsMax: 2,
    pluginMax: 2,
    queueMax: 20,
    // r230 按工作区停用 / 启用(方案 1.1、1.3、1.4)
    toggleTimeoutMs: 15000, // 总时限,含排队
    toggleQueueMax: 5,
    togglePollMs: 50, // 发出请求后回读命令行配置的间隔
    toggleErrGraceMs: 300, // 回应报错后再等这么久,配置仍不是目标状态才算失败
    toggleOkGraceMs: 1000, // 回应成功后再等这么久,配置仍不是目标状态才算失败
    toggleSyncMs: 3000, // 回应之后同步其余空闲会话,每个的上限
    toggleRecheckMs: 1000, // 决定成败的回读存档至少给这么久(见 readBudget);轮询中的回读只给剩余时限
    stateTimeoutMs: 1500, // 面板读状态的上限:借会话读连接状态、读存档各不超过它
    ...overrides,
  };
  const catalogLimiter = makeLimiter(d.catalogMax, d.queueMax, d.now);
  const toolsLimiter = makeLimiter(d.toolsMax, d.queueMax, d.now);
  const pluginLimiter = makeLimiter(d.pluginMax, d.queueMax, d.now);
  // 停用 / 启用共用一条写队列(并发 1):命令行配置 .claude.json 是所有工作区共用的一个文件(方案 1.3)
  const writeLimiter = makeLimiter(1, d.toggleQueueMax, d.now);
  const ownPids = new Map(); // pid → Symbol token(按归属校验移除,避免旧清理定时误删新进程登记)
  const registerOwnPid = (pid) => {
    const token = Symbol('own-pid');
    ownPids.set(pid, token);
    return token;
  };
  const removeOwnPid = (pid, token) => {
    if (ownPids.get(pid) === token) ownPids.delete(pid);
  };
  const readFileCoalesced = createCoalescedReader((file, maxBytes) => d.readFile(file, maxBytes), () => d.platform);
  const catalog = new Map(); // 工作区(或中立目录)→ { value, at, fp, inflight }
  const toolsCache = new Map(); // `${工作区}\0${服务器}` → { value, at, expired }
  const toolsInflight = new Map();
  const pluginCache = new Map(); // 插件名 → { value, at, mtime, expired }
  const pluginInflight = new Map();
  // chat.js 注入的活会话查找(setLiveQueryLookup):list 给这个工作区可借用的进程(会话号匹配的在前),出错当作没有
  let lookup = { list: () => [], bumpMcpEpoch: () => null };
  const liveEntries = (args) => { try { const r = lookup.list(args); return Array.isArray(r) ? r : []; } catch { return []; } };
  /** 借一个活会话进程的查询对象:sessionOnly(读命令清单)只借这个会话号自己的进程;否则取第一个(读工具清单)。没有 → null。 */
  const findLive = ({ sessionId, cwd, sessionOnly = false }) => {
    const first = liveEntries({ sessionId, cwd })[0];
    if (!first?.query) return null;
    if (sessionOnly && !(typeof sessionId === 'string' && sessionId && first.sessionId === sessionId)) return null;
    return first.query;
  };
  // 命令行配置目录:按子进程环境(d.env())算,与起命令行进程时传的环境是同一份
  const configDir = () => cliConfigDir(d.env(), d.home());
  const timeoutError = (ms) => new CatalogError('CLI_TIMEOUT', `读取超时(${Math.round(ms / 1000)} 秒)`);
  const safeResolveCli = () => { try { return d.resolveCli() || null; } catch { return null; } };

  // ── cwd 门禁(接口二:相对路径、不存在或不是目录、家目录外且没跑过会话 → 不可用)─────────────────────
  // r243:经路径门禁(d.resolveWorkspace 返回门禁对象)按真实路径判定,工作区里指向外部的链接不可用;statSync 改异步。
  async function checkCwd(raw) {
    if (raw === undefined || raw === null || raw === '') return { cwd: null, invalid: false };
    if (typeof raw !== 'string' || !path.isAbsolute(raw)) return { cwd: null, invalid: true };
    const g = await Promise.resolve().then(() => d.resolveWorkspace(raw)).catch(() => null);
    if (!g || g.ok !== true || typeof g.lexical !== 'string') return { cwd: null, invalid: true };
    const st = await fsp.stat(g.lexical).catch(() => null);
    if (!st || !st.isDirectory()) return { cwd: null, invalid: true };
    return { cwd: g.lexical, invalid: false };
  }

  /** 工作区及其各级上级目录,到家目录(不含)或根目录为止;近的在前。 */
  function workspaceChain(ws) {
    const home = path.resolve(d.home());
    const out = [];
    let cur = path.resolve(ws);
    for (let i = 0; i < 64 && !sameCatalogPath(cur, home, d.platform); i += 1) {
      out.push(cur);
      const parent = path.dirname(cur);
      if (sameCatalogPath(parent, cur, d.platform)) break;
      cur = parent;
    }
    return out;
  }

  /**
   * 读清单的进程(命令清单两种、工具清单)的命令行层设置:PROBE_SETTINGS + extra + cleanupPeriodDays。
   * 每次起进程前现读命令行配置目录里的个人设置(cliConfigDir,与指纹读的同一个;带 CLAUDE_CONFIG_DIR 时是该目录下的,
   * 命令行清理的也是该目录下的记录,R229-10);限量非阻塞读普通文件(1 MiB 上限,挡住命名管道与超大文件);
   * 文件不存在 → 30,读不出或超限 → 36500(见 cleanupDaysFromText);
   * CLAUDE_CONFIG_DIR 是相对路径(配置目录不确定)→ 36500,一份记录都不删。
   */
  async function probeSettings(extra = {}) {
    const cfg = configDir();
    let days = CLEANUP_DAYS_MAX;
    if (!cfg.unsafe) {
      try { days = cleanupDaysFromText(await readFileCoalesced(cfg.settingsFile, MCP_JSON_MAX_BYTES)); }
      catch (e) { days = e?.code === 'ENOENT' ? CLEANUP_DAYS_DEFAULT : CLEANUP_DAYS_MAX; }
    }
    return { ...PROBE_SETTINGS, ...extra, cleanupPeriodDays: days };
  }

  // ── 进程:起、等握手、关 ────────────────────────────────────────────────────────────────────────
  /**
   * 检测 pid 是否已被新进程复用(r262 / R230-3):
   * spawnedAt 存在时异步调 d.startTimeOf(pid)(吞异常返回 null),返回有限正数且 actualStart > spawnedAt + 2000
   * 表示 PID 已被复用(原进程已退出,绝不 killTree);返回 null 时保守按原进程继续(兼容单测 mock)。
   */
  async function isPidReused(pid, spawnedAt) {
    if (typeof spawnedAt !== 'number' || !Number.isFinite(spawnedAt)) return false;
    let actualStart = null;
    try {
      const v = await d.startTimeOf(pid);
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) actualStart = v;
    } catch { actualStart = null; }
    return actualStart !== null && actualStart > spawnedAt + PID_REUSE_SLACK_MS;
  }

  /** 进程号:确认退出或 PID 被复用后按归属 token 从 ownPids 移除;关闭 closeGraceMs 后仍在且未复用 → 杀进程树(已杀过的不再杀)。 */
  function watchExit(pid, alreadyKilled = false, { spawnedAt = null, run = null, token = run?.pidToken } = {}) {
    const t0 = d.now();
    const wall0 = Date.now();
    let killed = alreadyKilled;
    const tick = async () => {
      try {
        if (token && ownPids.has(pid) && ownPids.get(pid) !== token) return;
        if (run?.pidReused || !d.alive(pid)) { removeOwnPid(pid, token); return; }
        if (await isPidReused(pid, spawnedAt)) {
          if (run) run.pidReused = true;
          removeOwnPid(pid, token);
          return;
        }
        if (token && ownPids.has(pid) && ownPids.get(pid) !== token) return;
        if (!d.alive(pid)) { removeOwnPid(pid, token); return; }
        const age = Math.max(d.now() - t0, Date.now() - wall0);
        if (!killed && age >= d.closeGraceMs) {
          killed = true;
          d.killTree(pid);
          if (!d.alive(pid)) { removeOwnPid(pid, token); return; }
        }
        if (age >= d.closeGraceMs + 10000) { removeOwnPid(pid, token); return; }
        setTimeout(tick, 200).unref?.();
      } catch {
        removeOwnPid(pid, token);
      }
    };
    setTimeout(tick, 200).unref?.();
  }

  const PROBE_SETTINGS_MAX_FILES = 16;
  const PROBE_SETTINGS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  const PROBE_SETTINGS_FILE_RE = /^catalog-settings-[0-9a-f]+\.json$/;

  /** r313:轻量有界裁剪同目录过期(>24h)或超量(>16)的 catalog-settings-*.json,静默容错不影响主链路。 */
  async function pruneOldProbeSettingsFiles(dir, keepName) {
    try {
      const names = (await fsp.readdir(dir)).filter((n) => PROBE_SETTINGS_FILE_RE.test(n) && n !== keepName);
      if (!names.length) return;
      const nowMs = d.now();
      const entries = [];
      for (const n of names) {
        const full = path.join(dir, n);
        try {
          const st = await fsp.stat(full);
          if (nowMs - st.mtimeMs > PROBE_SETTINGS_MAX_AGE_MS) {
            await fsp.unlink(full).catch(() => {});
          } else {
            entries.push({ full, mtimeMs: st.mtimeMs });
          }
        } catch { /* 已被清理或不可访问:忽略 */ }
      }
      const maxRemaining = Math.max(0, PROBE_SETTINGS_MAX_FILES - 1);
      if (entries.length > maxRemaining) {
        entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const dropCount = entries.length - maxRemaining;
        for (let i = 0; i < dropCount; i += 1) {
          await fsp.unlink(entries[i].full).catch(() => {});
        }
      }
    } catch { /* 静默容错 */ }
  }

  /** r313:低版本外置 CLI(<2.1.327)回退优先写自有空目录 0600 原子路径文件(避免内联 JSON 进 argv 与废弃警告)。 */
  async function writeProbeSettingsFile(settings) {
    const text = JSON.stringify(settings);
    const hash = createHash('sha1').update(text).digest('hex').slice(0, 12);
    let dir;
    try { dir = d.neutralDir(); } catch { return null; }
    const baseName = `catalog-settings-${hash}.json`;
    const file = path.join(dir, baseName);
    try {
      const existing = await fsp.readFile(file, 'utf8');
      if (existing === text) {
        await fsp.chmod(file, 0o600).catch(() => {});
        const nowSec = d.now() / 1000;
        await fsp.utimes(file, nowSec, nowSec).catch(() => {});
        return file;
      }
    } catch { /* 不存在或不可读:重写 */ }
    const tmp = `${file}.${process.pid}-${randomUUID()}.tmp`;
    try {
      await fsp.writeFile(tmp, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      await fsp.chmod(tmp, 0o600).catch(() => {});
      await fsp.rename(tmp, file);
      void pruneOldProbeSettingsFiles(dir, baseName);
      return file;
    } catch (e) {
      if (e?.code !== 'EEXIST') await fsp.unlink(tmp).catch(() => {});
      try {
        if ((await fsp.readFile(file, 'utf8')) === text) return file;
      } catch { /* 写盘确实失败 */ }
      return null;
    }
  }

  /** r313:按 CLI 版本决定 native-catalog 探测进程的 settings 投递方式,消除 CLAUDE_SDK_SETTINGS_ARGV_DEPRECATED。 */
  async function resolveCatalogSettingsDelivery(cli, settings, deadline) {
    let ver = null;
    try {
      const left = deadline - d.now();
      const versionBudget = d.platform === 'win32' ? 6500 : 2500;
      if (left > 0) {
        const v = await raceTimeout(Promise.resolve().then(() => d.getCliVersion(cli)), Math.min(left, versionBudget));
        if (v !== TIMEOUT && Array.isArray(v)) ver = v;
      }
    } catch { ver = null; }
    if (ver && resolveDeliveryModes(ver).settingsDelivery === 'initialize') {
      return { settingsOpt: { ...settings }, settingsDelivery: 'initialize', requireSettingsApplied: true };
    }
    const file = await writeProbeSettingsFile(settings).catch(() => null);
    if (file) return { settingsOpt: file, settingsDelivery: undefined, requireSettingsApplied: false };
    return { settingsOpt: { ...settings }, settingsDelivery: 'argv', requireSettingsApplied: false };
  }

  function launch({ cli, cwd, settingSources, settings, settingsDelivery, requireSettingsApplied = false, noMcp }) {
    const run = { q: null, pid: null, pidToken: null, spawnedAt: null, pidReused: false, ended: false, closing: false, requireSettingsApplied: Boolean(requireSettingsApplied), endInput: () => {}, exited: null };
    let markExited;
    run.exited = new Promise((resolve) => { markExited = resolve; });
    const inputEnded = new Promise((resolve) => { run.endInput = resolve; });
    // 流式输入、一条消息都不推:命令行只等控制请求;结束输入 = 生成器返回,开发包随之关闭命令行的标准输入
    async function* noMessages() { await inputEnded; }
    const options = {
      cwd,
      settingSources: [...settingSources],
      settings: typeof settings === 'string' ? settings : { ...settings },
      ...(settingsDelivery ? { settingsDelivery } : {}),
      persistSession: false,
      env: d.env(),
      pathToClaudeCodeExecutable: cli,
      stderr: () => {},
      onProcessSpawned: (pid) => {
        if (!Number.isSafeInteger(pid) || pid <= 0) return;
        run.pid = pid;
        run.spawnedAt = d.now();
        const token = registerOwnPid(pid);
        run.pidToken = token;
        if (run.closing) {
          // 关闭之后才起来的(延迟起进程)先校验未复用再结束
          void (async () => {
            try {
              if (run.pidReused || !d.alive(pid)) { removeOwnPid(pid, token); return; }
              if (await isPidReused(pid, run.spawnedAt)) { run.pidReused = true; removeOwnPid(pid, token); return; }
              if (!d.alive(pid)) { removeOwnPid(pid, token); return; }
              d.killTree(pid);
              watchExit(pid, true, { spawnedAt: run.spawnedAt, run, token });
            } catch {
              removeOwnPid(pid, token);
            }
          })();
        }
      },
      ...(noMcp ? { mcpServers: {}, strictMcpConfig: true } : {}),
    };
    try {
      run.q = d.query({ prompt: noMessages(), options });
    } catch {
      run.ended = true;
      markExited();
      return run;
    }
    (async () => {
      try { for await (const _m of run.q) { /* 消息一律丢弃:只用控制请求 */ } } catch { /* 进程退出或被关 */ }
      finally { run.ended = true; markExited(); }
    })();
    return run;
  }

  /** Windows 上带 MCP 子进程的先杀整树再关(treeFirst);其余先关,closeGraceMs 后仍在再杀树。 */
  function closeRun(run, { treeFirst = false } = {}) {
    if (!run || run.closing) return;
    run.closing = true;
    const pid = run.pid;
    const spawnedAt = run.spawnedAt;
    const token = run.pidToken;
    if (treeFirst && pid) {
      void (async () => {
        try {
          if (!run.pidReused && d.alive(pid)) {
            if (await isPidReused(pid, spawnedAt)) {
              run.pidReused = true;
              removeOwnPid(pid, token);
              return;
            }
            if (d.alive(pid)) {
              d.killTree(pid);
              watchExit(pid, true, { spawnedAt, run, token });
            } else {
              removeOwnPid(pid, token);
            }
          } else {
            removeOwnPid(pid, token);
          }
        } catch {
          removeOwnPid(pid, token);
        } finally {
          try { run.endInput(); } catch { /* 忽略 */ }
          try { run.q?.close(); } catch { /* 已关 */ }
        }
      })();
      return;
    }
    try { run.endInput(); } catch { /* 忽略 */ }
    try { run.q?.close(); } catch { /* 已关 */ }
    if (pid) watchExit(pid, false, { spawnedAt, run, token });
  }

  /** 等启动握手。握手前进程退出 / 起不来 → CLI_UNAVAILABLE(定稿补充 1);到总时限 → CLI_TIMEOUT。 */
  async function awaitHandshake(run, deadline, timeoutMs) {
    if (!run.q) throw new CatalogError('CLI_UNAVAILABLE');
    let initP;
    try { initP = Promise.resolve(run.q.initializationResult()); } catch (e) { initP = Promise.reject(e); }
    const r = await raceTimeout(Promise.race([
      initP.then((v) => ({ v }), (e) => ({ e })),
      run.exited.then(() => ({ exited: true })),
    ]), deadline - d.now());
    if (r === TIMEOUT) throw timeoutError(timeoutMs);
    if (r.exited || r.e) throw new CatalogError('CLI_UNAVAILABLE');
    // r313:走 initialize 投递安全探测设置时必须确认生效(fail-closed),未确认按不可用中止。
    if (run.requireSettingsApplied && r.v?.settings_applied !== true) throw new CatalogError('CLI_UNAVAILABLE');
    return r.v;
  }

  /**
   * 反复调 mcpServerStatus(),直到目标服务器不是 pending。borrowed=true(借活会话):调用失败 → 内部码 SESSION_GONE(调用方改走自起进程)。
   * 自起进程:握手后退出 → PROBE_CLOSED;不支持 mcp_status → CLI_TOO_OLD;一直不在结果里 → MCP_NOT_FOUND;到总时限 → CLI_TIMEOUT。
   */
  async function pollServer(q, name, deadline, { exited = NEVER, borrowed = false } = {}) {
    const t0 = d.now();
    for (;;) {
      let req;
      try { req = Promise.resolve(q.mcpServerStatus()); } catch (e) { req = Promise.reject(e); }
      // 进程已退出排在前面:两边都已兑现时以退出为准(退出后的应答不可信)
      const r = await raceTimeout(Promise.race([
        exited.then(() => ({ exited: true })),
        req.then((v) => ({ v }), (e) => ({ e })),
      ]), deadline - d.now());
      if (r === TIMEOUT) throw timeoutError(d.toolsTimeoutMs);
      if (r.exited) throw new CatalogError(borrowed ? 'SESSION_GONE' : 'PROBE_CLOSED');
      if (r.e) {
        if (/unknown|unsupported|not supported/i.test(String(r.e?.message || r.e))) throw new CatalogError('CLI_TOO_OLD');
        throw new CatalogError(borrowed ? 'SESSION_GONE' : 'PROBE_CLOSED');
      }
      const s = (Array.isArray(r.v) ? r.v : []).find((x) => x && x.name === name);
      if (s && s.status !== 'pending') return s;
      if (!s && d.now() - t0 >= d.notFoundGraceMs) throw new CatalogError('MCP_NOT_FOUND');
      const wait = Math.min(d.pollMs, deadline - d.now());
      if (wait <= 0) throw timeoutError(d.toolsTimeoutMs);
      await sleep(wait);
    }
  }

  // ── 清单(命令与代理共用):缓存、指纹、排队 ──────────────────────────────────────────────────────
  async function walkMd(dir, depth, out, budget) {
    if (budget.left < 0) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    try { const s = await fsp.stat(dir); out.push(`${dir}${path.sep}|${s.mtimeMs}`); } catch { /* 刚被删 */ }
    for (const ent of entries) {
      if (budget.left < 0) return;
      const full = path.join(dir, ent.name);
      const { isDir, isFile } = await direntKind(dir, ent);
      if (isDir) { if (depth < 3) await walkMd(full, depth + 1, out, budget); continue; }
      if (!isFile || !/\.md$/i.test(ent.name)) continue;
      budget.left -= 1;
      if (budget.left < 0) return;
      try { const s = await fsp.stat(full); out.push(`${full}|${s.mtimeMs}|${s.size}`); } catch { /* 刚被删 */ }
    }
  }

  /**
   * 配置指纹(方案 1.5):三处设置、插件两份登记、个人与工作区(及上级目录)的 commands / skills / agents 下 3 层内的 .md、命令行路径与修改时间。
   * 不含 ~/.claude.json(命令行每次启动都改写它)。.md 超过 2000 个时只记目录本身。
   * 个人部分(设置、插件两份登记、commands / skills / agents)在命令行配置目录下(cliConfigDir);该目录不确定
   * (CLAUDE_CONFIG_DIR 是相对路径)时,个人部分换成一行固定标记加变量原值,变量改了指纹随之变。
   */
  async function fingerprint(cwd) {
    const env = d.env();
    const cfg = cliConfigDir(env, d.home());
    const statLine = async (p) => { try { const s = await fsp.stat(p); return `${p}|${s.mtimeMs}|${s.size}`; } catch { return `${p}|-`; } };
    const files = cfg.unsafe ? [] : [
      cfg.settingsFile,
      path.join(cfg.dir, 'plugins', 'installed_plugins.json'),
      path.join(cfg.dir, 'plugins', 'known_marketplaces.json'),
    ];
    if (cwd) files.push(path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json'));
    const parts = await Promise.all(files.map(statLine));
    if (cfg.unsafe) parts.push(`config-dir-unsafe|${env.CLAUDE_CONFIG_DIR}`);
    const subs = ['commands', 'skills', 'agents'];
    const dirs = cfg.unsafe ? [] : subs.map((s) => path.join(cfg.dir, s));
    if (cwd) for (const base of workspaceChain(cwd)) for (const s of subs) dirs.push(path.join(base, '.claude', s));
    const walked = [];
    const budget = { left: FP_FILES_MAX };
    for (const dir of dirs) await walkMd(dir, 1, walked, budget);
    if (budget.left < 0) parts.push(...await Promise.all(dirs.map(statLine)));
    else parts.push(...walked);
    const cli = safeResolveCli();
    parts.push(`cli|${cli ? await statLine(cli) : '-'}`);
    parts.sort();
    return createHash('sha1').update(parts.join('\n')).digest('hex');
  }

  /** 已装插件名(不带市场后缀);读不出、配置目录不确定 → 空表。 */
  async function readInstalledPluginNames() {
    try {
      const cfg = configDir();
      if (cfg.unsafe) return [];
      const j = JSON.parse(await fsp.readFile(path.join(cfg.dir, 'plugins', 'installed_plugins.json'), 'utf-8'));
      const names = new Set();
      for (const k of Object.keys(j?.plugins || {})) { const bare = k.split('@')[0]; if (bare) names.add(bare); }
      return [...names];
    } catch { return []; }
  }

  /** 起清单进程读一次启动握手(命令与代理),读完即关。总时限 catalogTimeoutMs,含排队。 */
  async function probeCatalog(cwd) {
    const deadline = d.now() + d.catalogTimeoutMs;
    const release = await catalogLimiter.acquire(deadline).catch((e) => {
      throw e.code === 'CLI_TIMEOUT' ? timeoutError(d.catalogTimeoutMs) : e;
    });
    try {
      const cli = safeResolveCli();
      if (!cli) throw new CatalogError('CLI_UNAVAILABLE');
      const pluginNames = await readInstalledPluginNames();
      const settings = await raceTimeout(probeSettings(), deadline - d.now());
      if (settings === TIMEOUT || d.now() >= deadline) throw timeoutError(d.catalogTimeoutMs);
      const delivery = await resolveCatalogSettingsDelivery(cli, settings, deadline);
      if (d.now() >= deadline) throw timeoutError(d.catalogTimeoutMs);
      // 有工作区:三层设置都读(只给 ['user'] 时工作区的命令、技能、代理全部消失,E15)。
      // 没有工作区:中立目录只读个人这一层;中立目录自己的工作区、本地两层设置不属于任何工作区,不读(AUTO-SECURITY-1 第 2 条)。
      const run = cwd
        ? launch({ cli, cwd, settingSources: ['user', 'project', 'local'], settings: delivery.settingsOpt, settingsDelivery: delivery.settingsDelivery, requireSettingsApplied: delivery.requireSettingsApplied, noMcp: true })
        : launch({ cli, cwd: d.neutralDir(), settingSources: ['user'], settings: delivery.settingsOpt, settingsDelivery: delivery.settingsDelivery, requireSettingsApplied: delivery.requireSettingsApplied, noMcp: true });
      try {
        const init = await awaitHandshake(run, deadline, d.catalogTimeoutMs);
        return {
          commands: Array.isArray(init?.commands) ? init.commands : null,
          agents: Array.isArray(init?.agents) ? init.agents : null,
          pluginNames,
        };
      } finally { closeRun(run); }
    } finally { release(); }
  }

  function catalogEntry(key) {
    let e = catalog.get(key);
    if (!e) e = { value: null, at: 0, fp: null, inflight: null };
    setBounded(catalog, key, e, CATALOG_KEYS_MAX);
    return e;
  }

  /**
   * 方案 1.5:指纹未变且不到 10 分钟 → 缓存;否则起(或加入同工作区正在跑的)清单进程。
   * 有旧值时最多等 staleWaitMs:读到返回新值;没读完返回旧值 + stale(进程继续读完写缓存);读失败返回旧值 + stale + error。
   * 没有旧值:等读完(总时限 8 秒),失败给 value:null + error。
   */
  async function getCatalog(cwd, refresh) {
    const e = catalogEntry(cwd || NEUTRAL_KEY);
    const fp = await fingerprint(cwd);
    if (e.value && !refresh && e.fp === fp && d.now() - e.at < d.catalogTtlMs) {
      return { value: e.value, origin: 'cache', stale: false, error: null, at: e.at };
    }
    if (!e.inflight) {
      e.inflight = (async () => {
        try {
          const value = await probeCatalog(cwd);
          e.value = value;
          e.at = d.now();
          e.fp = fp;
          return { ok: true, value, at: e.at };
        } catch (err) {
          return { ok: false, error: nativeError(err) };
        } finally { e.inflight = null; }
      })();
    }
    const run = e.inflight;
    if (e.value) {
      const old = { value: e.value, at: e.at };
      const r = await raceTimeout(run, d.staleWaitMs);
      if (r === TIMEOUT) return { value: old.value, origin: 'cache', stale: true, error: null, at: old.at };
      if (r.ok) return { value: r.value, origin: 'probe', stale: false, error: null, at: r.at };
      return { value: old.value, origin: 'cache', stale: true, error: r.error, at: old.at };
    }
    const r = await run;
    if (r.ok) return { value: r.value, origin: 'probe', stale: false, error: null, at: r.at };
    return { value: null, origin: 'probe', stale: false, error: r.error, at: d.now() };
  }

  async function sessionMcpCommands(q, ctx) {
    let p;
    try { p = Promise.resolve(q.supportedCommands()); } catch { return []; }
    const r = await raceTimeout(p.then((v) => v, () => []), d.sessionCommandsTimeoutMs);
    return r === TIMEOUT ? [] : buildMcpCommandList(r, ctx);
  }

  /**
   * 斜杠命令。返回 { commands, native };commands 为 null 表示没读到(调用方用内置命令兜底)。永不抛错。
   * cwd 不可用 → 按中立目录读,error=INVALID_INPUT;MCP 提示与技能命令只取自 sessionId 对应的、正在运行的、工作区与请求相同的会话进程。
   */
  async function readCommands({ cwd, sessionId, refresh } = {}) {
    try {
      const c = await checkCwd(cwd);
      // r249a:未信任的工作区不在其中起清单进程:按中立目录、只读个人这一层(user + 空 MCP),结果带 workspaceTrusted:false。
      const trusted = c.cwd ? await d.isTrusted(c.cwd) : true;
      const catCwd = trusted ? c.cwd : null;
      const cat = await getCatalog(catCwd, !!refresh);
      let error = cat.error;
      let commands = null;
      if (cat.value) {
        if (Array.isArray(cat.value.commands)) commands = buildCommandList(cat.value.commands, new Set(cat.value.pluginNames));
        else error = error || nativeError(new CatalogError('CLI_TOO_OLD'));
      }
      // MCP 提示与技能命令只取这个会话号、且工作区与请求相同的进程;不按工作区找别的会话;没有可用工作区不借(安全审计修复四)
      if (commands && catCwd && typeof sessionId === 'string' && sessionId) {
        const q = findLive({ sessionId, cwd: c.cwd, sessionOnly: true });
        if (q) {
          const names = new Set(commands.map((x) => x.name));
          const ctx = {
            pluginNames: new Set(cat.value?.pluginNames || []),
            baseCommandNames: new Set(commands.map((x) => x.name.replace(/^\/+/, ''))),
          };
          for (const m of await sessionMcpCommands(q, ctx)) if (!names.has(m.name)) { names.add(m.name); commands.push(m); }
        }
      }
      if (!error && c.invalid) error = nativeError(new CatalogError('INVALID_INPUT', '工作区路径不可用,已按中立目录读取'));
      // r243:工作区路径被门禁拒绝或不可用时另在顶层带 error(不论命令行读取是否出错;前端只读 native,菜单照常)
      return { commands, native: nativeOf(cat.origin, cat.stale, error, cat.at), ...(trusted ? {} : { workspaceTrusted: false }), ...(c.invalid ? { error: '工作区路径不可用,已按中立目录读取' } : {}) };
    } catch (err) {
      return { commands: null, native: nativeOf('probe', false, nativeError(err), d.now()) };
    }
  }

  // ── 子代理 ────────────────────────────────────────────────────────────────────────────────────
  async function listAgentFiles(dir, { withJson = false } = {}) {
    const out = [];
    async function walk(cur, depth) {
      let entries;
      try { entries = await fsp.readdir(cur, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (out.length >= AGENT_FILES_MAX) return;
        const { isDir, isFile } = await direntKind(cur, ent);
        const full = path.join(cur, ent.name);
        if (isDir) { if (depth < 3 && !ent.name.startsWith('.')) await walk(full, depth + 1); continue; }
        const isJson = withJson && depth === 1 && /\.json$/i.test(ent.name);
        if (!isFile || (!/\.md$/i.test(ent.name) && !isJson)) continue;
        let content;
        try { content = await readHead(full, AGENT_HEAD_BYTES); } catch { continue; }
        const info = agentInfoFromFile(ent.name, content);
        if (info.name) out.push({ ...info, file: full, format: isJson ? 'json' : 'md', top: depth === 1 });
      }
    }
    await walk(dir, 1);
    return out;
  }

  async function projectAgentIndex(ws) {
    const index = new Map();
    // 个人代理目录(配置目录在工作区链上时跳过它,免得个人代理被算成工作区的);配置目录不确定时无从跳过
    const cfg = configDir();
    const userDir = cfg.unsafe ? null : path.resolve(cfg.dir, 'agents');
    for (const base of workspaceChain(ws)) {
      const dir = path.join(base, '.claude', 'agents');
      if (userDir && sameCatalogPath(dir, userDir, d.platform)) continue;
      for (const f of await listAgentFiles(dir)) if (!index.has(f.name)) index.set(f.name, { file: f.file });
    }
    return index;
  }

  /** 子代理。返回 { agents, native };永不抛错。没读到原生代理表时只列个人目录文件(loaded:null)。 */
  async function readAgents({ cwd, refresh } = {}) {
    try {
      const c = await checkCwd(cwd);
      // r249a:未信任的工作区不在其中起清单进程:按中立目录、只读个人这一层(user + 空 MCP),结果带 workspaceTrusted:false。
      const trusted = c.cwd ? await d.isTrusted(c.cwd) : true;
      const catCwd = trusted ? c.cwd : null;
      const cfg = configDir(); // 个人代理目录在命令行配置目录下;不确定时不列个人目录文件
      const [cat, userFiles, projectIndex] = await Promise.all([
        getCatalog(catCwd, !!refresh),
        cfg.unsafe ? Promise.resolve([]) : listAgentFiles(path.join(cfg.dir, 'agents'), { withJson: true }),
        catCwd ? projectAgentIndex(catCwd) : Promise.resolve(new Map()),
      ]);
      let error = cat.error;
      let nativeAgents = null;
      if (cat.value) {
        if (Array.isArray(cat.value.agents)) nativeAgents = cat.value.agents;
        else error = error || nativeError(new CatalogError('CLI_TOO_OLD'));
      }
      const pluginNames = new Set(cat.value?.pluginNames || []);
      const agents = mergeAgentLists({ nativeAgents, userFiles, projectIndex, pluginNames });
      if (!error && c.invalid) error = nativeError(new CatalogError('INVALID_INPUT', '工作区路径不可用,已按中立目录读取'));
      // r243:同 readCommands,工作区路径不可用时另在顶层带 error(契约:200 + error)
      return { agents, native: nativeOf(cat.origin, cat.stale, error, cat.at), ...(c.invalid ? { error: '工作区路径不可用,已按中立目录读取' } : {}) };
    } catch (err) {
      return { agents: [], native: nativeOf('probe', false, nativeError(err), d.now()) };
    }
  }

  // ── MCP 工具清单 ──────────────────────────────────────────────────────────────────────────────
  function shapeServerStatus(s) {
    const status = ['connected', 'failed', 'needs-auth', 'disabled'].includes(s?.status) ? s.status : 'failed';
    const out = { status };
    const scope = cleanText(s?.scope);
    if (scope) out.scope = scope;
    if (status === 'connected') {
      out.tools = (Array.isArray(s.tools) ? s.tools : []).map((t) => {
        const a = t?.annotations || {};
        return {
          name: cleanText(t?.name),
          ...(typeof a.readOnly === 'boolean' ? { readOnly: a.readOnly } : {}),
          ...(typeof a.destructive === 'boolean' ? { destructive: a.destructive } : {}),
          ...(typeof a.openWorld === 'boolean' ? { openWorld: a.openWorld } : {}),
        };
      }).filter((t) => t.name);
    } else {
      out.tools = null;
      const reason = cleanText(s?.error);
      let sm = cleanText(s?.serverMessage, 500);
      if (!sm && typeof s?.error === 'string') {
        sm = parseMcpServerMessage(s.error);
      }
      if (sm) out.serverMessage = sm;
      if (reason) out.error = reason;
      else if (sm) out.error = sm;
      else if (status === 'failed') out.error = FAILED_NO_REASON;
    }
    return out;
  }

  // ── 命令行配置(存档)只读:这个工作区的停用名单与服务器条目(r230 方案 1.6)────────────────────────────
  // 按名字或路径查键只认对象自有属性:__proto__、constructor 这类名字取不到原型上的东西
  const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const ownValue = (obj, key) => (isPlainObject(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined);
  const ownKeys = (obj) => (isPlainObject(obj) ? Object.keys(obj) : []);

  /**
   * 读一个 JSON 对象文件(只认普通文件,超过 maxBytes 字节按读不出):不存在 → null;读不出、解析失败、顶层不是对象
   * → 抛 STORE_UNREADABLE。解析前剥离 UTF-8 BOM;Windows 下遇瞬时文件锁(EBUSY/EPERM/EACCES)短重试。内容不写日志。
   */
  async function readJsonObject(file, maxBytes) {
    const retryDelays = d.platform === 'win32' && Array.isArray(d.winRetryDelaysMs) ? d.winRetryDelaysMs : [];
    let text;
    for (let attempt = 0; ; attempt += 1) {
      try {
        text = await readFileCoalesced(file, maxBytes);
        break;
      } catch (e) {
        if (e?.code === 'ENOENT') return null;
        if (attempt < retryDelays.length && WIN_RETRY_CODES.has(e?.code)) {
          await sleep(retryDelays[attempt]);
          continue;
        }
        const err = new CatalogError('STORE_UNREADABLE');
        err.causeCode = e?.code || 'READ_ERROR';
        throw err;
      }
    }
    let j;
    try { j = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch {
      const err = new CatalogError('STORE_UNREADABLE');
      err.causeCode = 'INVALID_JSON';
      throw err;
    }
    if (!isPlainObject(j)) {
      const err = new CatalogError('STORE_UNREADABLE');
      err.causeCode = 'NOT_OBJECT';
      throw err;
    }
    return j;
  }

  /**
   * 工作区在 projects 里的键:依次试 realpath 后 NFC(命令行写入时的形式)、realpath 原样、给的路径;
   * 都没有时找末段同名的键,用 canonicalCwdWithin 比对(符号链接别名、Windows 分隔符与大小写)。找不到 → null。
   */
  async function projectKeyOf(projects, ws) {
    if (!isPlainObject(projects)) return null;
    // r243:网络共享形态的工作区不解析(Windows 上取真实路径会连到路径里的主机)。整个查找共用一个期限(REALPATH_TIMEOUT_MS):
    // 取工作区的真实路径、末段同名各键的取真实路径都限时并走按卷熔断,任一步超时不再往下比(审计后定案第 5 条;原来后两步是
    // 同步的 canonicalCwd,键落在卡住的挂载上会冻住主线程)。
    if (isWindowsNetworkPath(ws, d.platform)) return null;
    const deadline = Date.now() + REALPATH_TIMEOUT_MS;
    const limit = () => ({ platform: d.platform, timeoutMs: deadline - Date.now() });
    const probe = await realpathOutcome(ws, limit());
    if (probe.timedOut) return null;
    const real = probe.real || null; // 不存在或无权限:只试给的路径
    for (const k of real ? [real.normalize('NFC'), real, ws] : [ws]) if (Object.hasOwn(projects, k)) return k;
    const lastSeg = (p) => {
      const b = path.basename(String(p).replace(/[/\\]+$/, '')).normalize('NFC');
      return d.platform === 'win32' ? b.toLowerCase() : b;
    };
    const seg = lastSeg(ws);
    if (!seg) return null;
    const canon = await canonicalCwdWithin(ws, limit());
    if (canon.timedOut) return null;
    // 网络共享形态的键跳过,不取真实路径(r243)
    for (const k of Object.keys(projects)) {
      if (isWindowsNetworkPath(k, d.platform) || lastSeg(k) !== seg) continue;
      const c = await canonicalCwdWithin(k, limit());
      if (c.timedOut) return null;
      if (c.canonical === canon.canonical) return k;
    }
    return null;
  }

  /** 配置里的一个服务器条目 → { scope, type, command, args },不带 env、请求头、地址;type 缺省按 stdio(命令行同此)。 */
  function storedEntry(scope, raw) {
    if (!isPlainObject(raw)) return { scope, type: null, command: null, args: null };
    const type = ownValue(raw, 'type');
    const command = ownValue(raw, 'command');
    const args = ownValue(raw, 'args');
    return {
      scope,
      type: type === undefined ? 'stdio' : (typeof type === 'string' ? type : null),
      command: typeof command === 'string' && command ? command : null,
      args: args === undefined ? [] : (Array.isArray(args) && args.every((a) => typeof a === 'string') ? [...args] : null),
    };
  }

  /**
   * 命令行配置里这个工作区的 MCP 部分(只读,不起进程):<配置目录>/.claude.json(cliConfigDir)与 <工作区>/.mcp.json。
   * 返回 { disabled, localNames, projectNames, entry(name) };配置目录不确定、读不出、解析失败、顶层不是对象 → { unreadable: true };
   * 文件不存在按空处理。disabled = projects[<工作区键>].disabledMcpServers 里的字符串(原名);entry(name) 按 local → project → user
   * 取第一处有这个名字的条目(storedEntry),都没有 → null。只取这几项,账号等其他字段不读出、不返回。
   */
  async function readStoredMcpConfig(ws) {
    const cfg = configDir();
    if (cfg.unsafe) return { unreadable: true };
    const [globalRes, mcpRes] = await Promise.all([
      readJsonObject(cfg.globalConfigFile, CLI_CONFIG_MAX_BYTES).then(
        (v) => ({ ok: true, value: v }),
        (e) => ({ ok: false, err: e }),
      ),
      readJsonObject(path.join(ws, '.mcp.json'), MCP_JSON_MAX_BYTES).then(
        (v) => ({ ok: true, value: v }),
        (e) => ({ ok: false, err: e }),
      ),
    ]);
    if (!globalRes.ok) {
      if (globalRes.err?.code === 'STORE_UNREADABLE') return { unreadable: true };
      throw globalRes.err;
    }
    let mcpJson = null;
    let projectMcpUnreadable = false;
    if (mcpRes.ok) {
      mcpJson = mcpRes.value;
    } else if (mcpRes.err?.code === 'STORE_UNREADABLE') {
      projectMcpUnreadable = true;
      console.warn(`[native-catalog] 工作区 .mcp.json 不可读(code=${mcpRes.err?.causeCode || 'STORE_UNREADABLE'}),已降级为空项目名单`);
    } else {
      throw mcpRes.err;
    }
    const globalConfig = globalRes.value;
    const projects = ownValue(globalConfig, 'projects');
    const key = await projectKeyOf(projects, ws);
    const proj = key === null ? undefined : ownValue(projects, key);
    const disabled = ownValue(proj, 'disabledMcpServers');
    const local = ownValue(proj, 'mcpServers');
    const project = ownValue(mcpJson, 'mcpServers');
    const scopes = [['local', local], ['project', project], ['user', ownValue(globalConfig, 'mcpServers')]];
    return {
      disabled: Array.isArray(disabled) ? disabled.filter((n) => typeof n === 'string') : [],
      localNames: ownKeys(local),
      projectNames: ownKeys(project),
      ...(projectMcpUnreadable ? { projectMcpUnreadable: true } : {}),
      entry(name) {
        for (const [scope, servers] of scopes) if (isPlainObject(servers) && Object.hasOwn(servers, name)) return storedEntry(scope, servers[name]);
        return null;
      },
    };
  }

  /**
   * 工具清单进程的放行条目(方案 1.7,R229-11;要起进程时用,带 refresh 时先算它决定起进程还是借会话,见 runTools)。
   * 名字合命令行放行名单 → { serverName }(不读配置);否则按 local → project → user 取配置里的条目:
   * stdio 且有启动命令 → { serverCommand: [command, ...args] }(E4);http / sse → 409 甲;三处都没有、
   * 或条目里没有可用的启动命令 → 409 乙;配置读不出 → 503。条目只含启动命令与参数(不含 env、请求头),不写日志。
   */
  async function allowEntryFor(ws, name) {
    if (typeof name !== 'string' || !name) throw new CatalogError('INVALID_INPUT', 'MCP 服务器名不合规');
    if (ALLOW_NAME_RE.test(name)) return { serverName: name };
    const store = await readStoredMcpConfig(ws);
    if (store.unreadable) throw new CatalogError('STORE_UNREADABLE');
    const e = store.entry(name);
    if (!e && store.projectMcpUnreadable) throw new CatalogError('STORE_UNREADABLE');
    if (e && (e.type === 'http' || e.type === 'sse')) throw new CatalogError('MCP_NAME_UNSUPPORTED', NAME_UNSUPPORTED.remote);
    if (!e || e.type !== 'stdio' || !e.command || !e.args) throw new CatalogError('MCP_NAME_UNSUPPORTED', NAME_UNSUPPORTED.noCommand);
    return { serverCommand: [e.command, ...e.args] };
  }

  /**
   * 起工具清单进程:不连其余服务器,只放行被点开的那一个(allowedMcpServers,E11;条目见 allowEntryFor);取完即关。
   * r249b(接口 3.2):进程在工作区里起、会读 .mcp.json —— 名单读不全时不起(读不出的那份里可能有同名的仓库服务器);
   * 否则未批准、已拒绝的名字放进命令行层 disabledMcpjsonServers(按启动命令放行时,命令相同的未批准服务器也不起)。
   */
  async function probeTools(ws, name, deadline, allow) {
    const mj = await d.mcpjsonLaunch(ws);
    if (mj.noMcp) throw new CatalogError('MCP_NOT_APPROVED', notApprovedBody('unreadable').error);
    const release = await toolsLimiter.acquire(deadline).catch((e) => {
      throw e.code === 'CLI_TIMEOUT' ? timeoutError(d.toolsTimeoutMs) : e;
    });
    try {
      const cli = safeResolveCli();
      if (!cli) throw new CatalogError('CLI_UNAVAILABLE');
      const settings = await raceTimeout(
        probeSettings({ allowedMcpServers: [allow], ...(mj.off.length ? { disabledMcpjsonServers: mj.off } : {}) }),
        deadline - d.now(),
      );
      if (settings === TIMEOUT || d.now() >= deadline) throw timeoutError(d.toolsTimeoutMs);
      const delivery = await resolveCatalogSettingsDelivery(cli, settings, deadline);
      if (d.now() >= deadline) throw timeoutError(d.toolsTimeoutMs);
      const run = launch({ cli, cwd: ws, settingSources: ['user', 'project', 'local'], settings: delivery.settingsOpt, settingsDelivery: delivery.settingsDelivery, requireSettingsApplied: delivery.requireSettingsApplied, noMcp: false });
      try {
        await awaitHandshake(run, deadline, d.toolsTimeoutMs);
        return await pollServer(run.q, name, deadline, { exited: run.exited });
      } catch (err) {
        // 按启动命令放行后结果里仍没有它(命令写法与配置对不上,如 ${VAR})→ 409 丙,不报「没有这个服务器」
        if (allow.serverCommand && err?.code === 'MCP_NOT_FOUND') throw new CatalogError('MCP_NAME_UNSUPPORTED', NAME_UNSUPPORTED.notListed);
        throw err;
      } finally { closeRun(run, { treeFirst: d.platform === 'win32' }); }
    } finally { release(); }
  }

  async function runTools({ ws, name, sessionId, refresh, deadline }) {
    const isPlugin = name.startsWith('plugin:');
    // 自起进程的放行条目(allowEntryFor),用到时才算、只算一次。插件带的服务器按名字放行无效(E11),起不了进程;
    // 名字不合放行名单又拉不起来的(http / sse、三处都没有、配置读不出)把 409 / 503 记进 allowErr,只能借会话(接口 2.3)。
    let allow = null;
    let allowErr = null;
    const launchable = async () => {
      if (isPlugin) return false;
      if (!allow && !allowErr) {
        try { allow = await allowEntryFor(ws, name); } catch (e) {
          if (e?.code !== 'MCP_NAME_UNSUPPORTED' && e?.code !== 'STORE_UNREADABLE') throw e;
          allowErr = e;
        }
      }
      return !!allow;
    };
    // 刷新 = 起新进程读当时磁盘上的配置(方案 1.5);起不了进程的刷新也借会话,没有可借的才报错
    if (!refresh || !(await launchable())) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const q = findLive({ sessionId, cwd: ws });
        if (!q) break;
        try {
          const s = await pollServer(q, name, deadline, { borrowed: true });
          return { value: shapeServerStatus(s), origin: 'session', at: d.now(), cache: true };
        } catch (err) {
          // 借用途中会话被关:能起进程的改走自起进程一次,起不了的再找一个会话
          if (err?.code === 'SESSION_GONE') { if (await launchable()) break; continue; }
          // 会话里没有(可能起得早于配置改动):能起进程的起进程再看;起不了的以会话的结果为准(404)
          if (err?.code === 'MCP_NOT_FOUND' && await launchable()) break;
          throw err;
        }
      }
      if (isPlugin) return { value: { status: 'needs-session', tools: null }, origin: 'probe', at: d.now(), cache: false };
    }
    if (!(await launchable())) throw allowErr;
    const s = await probeTools(ws, name, deadline, allow);
    return { value: shapeServerStatus(s), origin: 'probe', at: d.now(), cache: true };
  }

  /**
   * 一个 MCP 服务器的工具清单 → { status, error?, scope?, tools, native }(tools 里不含 enabled,由路由按响应时的停用表补)。
   * 出错抛 CatalogError(status 为 HTTP 状态码);有旧值时第 2–6 行的错误改回旧值 + stale + error。
   */
  async function readMcpTools({ cwd, sessionId, name, refresh } = {}) {
    const deadline = d.now() + d.toolsTimeoutMs;
    if (typeof name !== 'string' || !name || name.length > 128) throw new CatalogError('INVALID_INPUT', 'MCP 服务器名不合规');
    if (cwd === undefined || cwd === null || cwd === '') throw new CatalogError('INVALID_INPUT', '缺少工作区路径(cwd)');
    const c = await checkCwd(cwd);
    if (!c.cwd) throw new CatalogError('INVALID_INPUT', '工作区路径不可用');
    if (!(await d.isTrusted(c.cwd))) throw notTrustedError(c.cwd); // r249a:未信任不读工具清单(会起 MCP 服务器)
    const key = `${c.cwd}${KEY_SEP}${name}`;
    const cached = toolsCache.get(key);
    if (cached && !refresh && !cached.expired && d.now() - cached.at < d.toolsTtlMs) {
      return { ...cached.value, native: nativeOf('cache', false, null, cached.at) };
    }
    let run = toolsInflight.get(key);
    if (!run) {
      run = runTools({ ws: c.cwd, name, sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null, refresh: !!refresh, deadline })
        .then((r) => { if (r.cache) setBounded(toolsCache, key, { value: r.value, at: r.at, expired: false }, TOOLS_KEYS_MAX); return r; })
        .finally(() => { toolsInflight.delete(key); });
      toolsInflight.set(key, run);
    }
    try {
      const r = await run;
      return { ...r.value, native: nativeOf(r.origin, false, null, r.at) };
    } catch (err) {
      const e = asCatalogError(err);
      if (STALE_OK.has(e.code) && cached) return { ...cached.value, native: nativeOf('cache', true, nativeError(e), cached.at) };
      throw e;
    }
  }

  // ── 插件内容 ──────────────────────────────────────────────────────────────────────────────────
  /** 命令行配置目录里 installed_plugins.json 的修改时间;没有、读不出、配置目录不确定 → null(缓存只按时限失效)。 */
  async function installedMtime() {
    try {
      const cfg = configDir();
      if (cfg.unsafe) return null;
      return (await fsp.stat(path.join(cfg.dir, 'plugins', 'installed_plugins.json'))).mtimeMs;
    } catch { return null; }
  }

  /**
   * execFile 直接起命令行(无 shell、Windows 不经 cmd.exe);到时限杀进程树。不拒绝,结果里带 error / timedOut。
   * cwd 固定为中立目录(安全审计修复二):不给就继承后端进程的当前目录,那里的 .claude/settings.json 会被读;
   * 这个子命令还会带凭证发一次 count_tokens 请求(统计插件的常驻 token)。
   */
  function execDetails(cli, name, cwd, deadline) {
    return new Promise((resolve) => {
      let child = null;
      let timedOut = false;
      let finished = false;
      let timer = null;
      let spawnedAt = null;
      let pidToken = null;
      try {
        child = d.execFile(cli, pluginDetailsArgs(name), {
          cwd, shell: false, windowsHide: true, env: d.env(), encoding: 'utf8', maxBuffer: 2 * 1024 * 1024,
        }, (error, stdout, stderr) => {
          finished = true;
          clearTimeout(timer);
          if (child?.pid) {
            if (timedOut) watchExit(child.pid, true, { spawnedAt, token: pidToken });
            else removeOwnPid(child.pid, pidToken);
          }
          resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || ''), timedOut });
        });
      } catch (error) {
        resolve({ error, stdout: '', stderr: '', timedOut: false, spawnThrew: true });
        return;
      }
      if (child?.pid && !finished) {
        spawnedAt = d.now();
        pidToken = registerOwnPid(child.pid);
      }
      try { child?.stdin?.end(); } catch { /* 没有标准输入 */ }
      if (!finished) {
        timer = setTimeout(() => {
          if (finished) return;
          timedOut = true;
          const pid = child?.pid;
          if (pid) {
            const tok = pidToken;
            void (async () => {
              try {
                if (finished || !d.alive(pid)) { removeOwnPid(pid, tok); return; }
                if (await isPidReused(pid, spawnedAt)) { removeOwnPid(pid, tok); return; }
                if (finished || !d.alive(pid)) { removeOwnPid(pid, tok); return; }
                d.killTree(pid);
              } catch { /* 忽略清理期意外异常 */ }
            })();
          } else {
            try { child?.kill('SIGKILL'); } catch { /* 已退出 */ }
          }
        }, Math.max(0, deadline - d.now()));
      }
    });
  }

  async function runPlugin(name, mtime) {
    const deadline = d.now() + d.pluginTimeoutMs;
    const release = await pluginLimiter.acquire(deadline).catch((e) => {
      throw e.code === 'CLI_TIMEOUT' ? timeoutError(d.pluginTimeoutMs) : e;
    });
    try {
      const cli = safeResolveCli();
      if (!cli) throw new CatalogError('CLI_UNAVAILABLE');
      // 中立目录不可用 → CLI_UNAVAILABLE(prepareNeutralDir 抛出),不起进程,也不退回继承后端的当前目录
      const cwd = d.neutralDir();
      const r = await execDetails(cli, name, cwd, deadline);
      if (r.timedOut) throw timeoutError(d.pluginTimeoutMs);
      const err = r.error;
      // 起不来:文件不存在、不能执行(Node 的起进程错误带 syscall 'spawn …')
      if (err && (r.spawnThrew || (typeof err.code === 'string' && /^spawn/.test(String(err.syscall || ''))))) {
        throw new CatalogError('CLI_UNAVAILABLE');
      }
      const output = `${r.stdout}\n${r.stderr}`;
      if (err) {
        if (/not found/i.test(output)) throw new CatalogError('PLUGIN_NOT_FOUND');
        if (/unknown command/i.test(output)) throw new CatalogError('CLI_TOO_OLD');
        const firstLine = cleanText(output.split(/\r?\n/).find((l) => l.trim()) || '', 200);
        throw new CatalogError('CLI_FAILED', firstLine ? `${MESSAGES.CLI_FAILED}:${firstLine}` : MESSAGES.CLI_FAILED);
      }
      const p = parsePluginDetails(r.stdout);
      const value = {
        name,
        bare: name.split('@')[0],
        version: p.version,
        description: p.description,
        source: p.source,
        skills: p.skills,
        commands: [],
        agents: p.agents,
        hooks: p.hooks,
        mcpServers: p.mcpServers,
        lspServers: p.lspServers,
        hasMcp: p.mcpServers.length > 0,
        tokens: p.tokens,
        parsed: p.parsed,
        raw: cleanMultiline(r.stdout),
      };
      const at = d.now();
      setBounded(pluginCache, name, { value, at, mtime, expired: false }, PLUGIN_KEYS_MAX);
      return { value, at };
    } finally { release(); }
  }

  /** 插件内容 → 接口 2.4 的对象;出错抛 CatalogError。结果按名字缓存,installed_plugins.json 修改时间变化或满 10 分钟失效。 */
  async function readPluginDetails(name) {
    if (!isPluginNameOk(name)) throw new CatalogError('INVALID_INPUT', '插件名不合规');
    const mtime = await installedMtime();
    const cached = pluginCache.get(name);
    if (cached && !cached.expired && cached.mtime === mtime && d.now() - cached.at < d.pluginTtlMs) {
      return { ...cached.value, native: nativeOf('cache', false, null, cached.at) };
    }
    let run = pluginInflight.get(name);
    if (!run) {
      run = runPlugin(name, mtime).finally(() => { pluginInflight.delete(name); });
      pluginInflight.set(name, run);
    }
    try {
      const r = await run;
      return { ...r.value, native: nativeOf('probe', false, null, r.at) };
    } catch (err) {
      const e = asCatalogError(err);
      if (STALE_OK.has(e.code) && cached) return { ...cached.value, native: nativeOf('cache', true, nativeError(e), cached.at) };
      throw e;
    }
  }

  // ── MCP 服务器按工作区停用 / 启用(r230 方案 1.1–1.4;接口 2.1、2.2)──────────────────────────────────
  // 写入一律调命令行原生 toggleMcpServer,成败以回读命令行配置(存档)为准:回应时刻与落盘时刻不一致(R1、R2b),
  // 只看回应会把已写入的当成失败、把没写入的当成成功。命令行写存档时按磁盘当前内容合并(R3),任何进程都可以当执行者。
  const toggleTimeoutError = () => new CatalogError('CLI_TIMEOUT', `操作超时(${Math.round(d.toggleTimeoutMs / 1000)} 秒);状态以重新读取为准`);
  const errText = (err) => String(err?.message ?? err ?? '');
  // 进程是否已退出:知道进程号时以进程是否还在或已被复用为准(关闭后开发包的消息流先结束,命令行可能还在等 MCP 子进程);不知道时看消息流
  const runExited = (run) => (run.pid ? (run.pidReused || !d.alive(run.pid)) : run.ended);
  async function runExitedAsync(run) {
    if (!run.pid) return run.ended;
    if (run.pidReused || !d.alive(run.pid)) { removeOwnPid(run.pid, run.pidToken); return true; }
    if (await isPidReused(run.pid, run.spawnedAt)) {
      run.pidReused = true;
      removeOwnPid(run.pid, run.pidToken);
      return true;
    }
    if (!d.alive(run.pid)) { removeOwnPid(run.pid, run.pidToken); return true; }
    return false;
  }

  /**
   * 读存档,最多等 ms:到时返回 TIMEOUT,不再等卡住的文件调用(底层调用取消不了,结果丢弃);出错照常抛。
   * 停用 / 启用持着写锁读存档,不设上限时一次卡住的读取会让写锁永不释放(安全审计「重要 1」)。
   */
  const storeWithin = (ws, ms) => raceTimeout(readStoredMcpConfig(ws), ms);
  // 决定成败的那几次读存档(开始时、执行者退出后、到总时限后的最后一次)以剩余时限为上限,至少 toggleRecheckMs:
  // 到时限前后才轮到的这几次不因只剩几毫秒就判失败;轮询中的回读只给剩余时限,读不完的由到时后的最后一次回读决定
  const readBudget = (deadline) => Math.max(deadline - d.now(), d.toggleRecheckMs);

  /**
   * 存档里这个工作区的停用名单是否已是目标状态,读存档最多等 ms。读不出、到时按「不是」:命令行写到一半时可能读到半截文件,
   * 下一次再读。
   */
  async function storeAtTarget(ws, name, enabled, ms) {
    let store;
    try { store = await storeWithin(ws, ms); } catch { return false; }
    if (store === TIMEOUT || store.unreadable) return false;
    return store.disabled.includes(name) !== enabled;
  }

  /**
   * 在一个执行者上发 toggleMcpServer 并回读存档(方案 1.1 第 3 步):每 togglePollMs 回读一次,变成目标状态即成功,不等回应
   * (启用慢服务器时回应要等连接结果)。回应报错后 toggleErrGraceMs、回应成功后 toggleOkGraceMs 仍不是目标状态 → 失败;
   * 执行者途中退出(gone)→ 再回读一次;到总时限 → timeout。退出排在回应前面判断:退出后的回应不可信。
   * 返回 { ok: true } 或 { ok: false, kind: 'error' | 'unchanged' | 'exited' | 'timeout', err }。
   */
  async function attemptToggle(q, { ws, name, enabled, deadline, gone }) {
    const resp = { done: false, err: null, at: 0 };
    let req;
    try { req = Promise.resolve(q.toggleMcpServer(name, enabled)); } catch (e) { req = Promise.reject(e); }
    req.then(() => { resp.done = true; resp.at = d.now(); }, (e) => { resp.done = true; resp.err = e ?? new Error(''); resp.at = d.now(); });
    for (;;) {
      const left = deadline - d.now();
      if (left <= 0) return { ok: false, kind: 'timeout' };
      if (await storeAtTarget(ws, name, enabled, left)) return { ok: true };
      if (d.now() >= deadline) return { ok: false, kind: 'timeout' };
      if (gone()) {
        if (await storeAtTarget(ws, name, enabled, readBudget(deadline))) return { ok: true };
        if (d.now() >= deadline) return { ok: false, kind: 'timeout' };
        return { ok: false, kind: 'exited' };
      }
      if (resp.done && d.now() - resp.at >= (resp.err ? d.toggleErrGraceMs : d.toggleOkGraceMs)) {
        return resp.err ? { ok: false, kind: 'error', err: resp.err } : { ok: false, kind: 'unchanged' };
      }
      const wait = Math.min(d.togglePollMs, deadline - d.now());
      if (wait <= 0) return { ok: false, kind: 'timeout' };
      await sleep(wait);
    }
  }

  /** 失败结果 → 对外错误(接口 2.2)。插件服务器只走会话这条路;其余到这里时执行者是中和进程(会话失败已换过一次)。 */
  function toggleError(r, isPlugin) {
    if (r.kind === 'exited') {
      return isPlugin ? new CatalogError('NEEDS_SESSION', TOGGLE_MSG.needsSession) : new CatalogError('PROBE_CLOSED', TOGGLE_MSG.exited);
    }
    if (r.kind === 'unchanged') return new CatalogError('PROBE_CLOSED', TOGGLE_MSG.unchanged);
    const text = errText(r.err);
    if (SERVER_NOT_FOUND_RE.test(text)) return new CatalogError('MCP_NOT_FOUND', isPlugin ? TOGGLE_MSG.pluginNotFound : TOGGLE_MSG.notFound);
    // 认不出的报错一律 502 带原文第一行(不按子串判断版本过旧)
    const first = text.split(/\r?\n/).find((line) => line.trim()) || '';
    return new CatalogError('CLI_FAILED', `命令行执行失败:${cleanText(first, 200)}`);
  }

  /** 关中和进程并等它退出(Windows 先杀树;否则 closeGraceMs 后仍在由 watchExit 杀树),最长等 closeGraceMs + 10 秒。 */
  async function closeAndWait(run) {
    closeRun(run, { treeFirst: d.platform === 'win32' });
    const until = d.now() + d.closeGraceMs + 10000;
    const wallUntil = Date.now() + d.closeGraceMs + 10000;
    while (!(await runExitedAsync(run)) && d.now() < until && Date.now() < wallUntil) await sleep(50);
  }

  /**
   * 中和进程执行(方案 1.1 第 2、5、6 步):不加载任何 MCP 服务器(strictMcpConfig + 空 mcpServers;停用时不执行任何服务器命令,
   * 启用时命令行把目标启动一次、随进程结束)。进程登记进 after:成败定下、回应之后在队列内关闭并等它退出。
   * 握手前退出 → CLI_UNAVAILABLE;握手后存档写好前退出 → PROBE_CLOSED 甲;到总时限 → 先关进程、等退出,最后回读决定成败。
   */
  async function toggleViaNeutral(job, after) {
    if (d.now() >= job.deadline) throw toggleTimeoutError();
    const cli = safeResolveCli();
    if (!cli) throw new CatalogError('CLI_UNAVAILABLE');
    const settings = await raceTimeout(probeSettings(), job.deadline - d.now());
    if (settings === TIMEOUT || d.now() >= job.deadline) throw toggleTimeoutError();
    const delivery = await resolveCatalogSettingsDelivery(cli, settings, job.deadline);
    if (d.now() >= job.deadline) throw toggleTimeoutError();
    const run = launch({ cli, cwd: job.ws, settingSources: ['user', 'project', 'local'], settings: delivery.settingsOpt, settingsDelivery: delivery.settingsDelivery, requireSettingsApplied: delivery.requireSettingsApplied, noMcp: true });
    after.push(() => closeAndWait(run));
    let r;
    try {
      await awaitHandshake(run, job.deadline, d.toggleTimeoutMs);
      if (d.now() >= job.deadline) r = { ok: false, kind: 'timeout' };
      else r = await attemptToggle(run.q, { ...job, gone: () => run.ended || runExited(run) });
    } catch (err) {
      if (err?.code !== 'CLI_TIMEOUT') throw err;
      r = { ok: false, kind: 'timeout' };
    }
    if (r.ok) return;
    if (r.kind !== 'timeout') throw toggleError(r, false);
    // 写存档发生在连接服务器之前,被关之前可能已写入(R1):关完再回读
    await closeAndWait(run);
    if (!(await storeAtTarget(job.ws, job.name, job.enabled, readBudget(job.deadline)))) throw toggleTimeoutError();
  }

  /** 回应之后、仍占着写队列:对这个工作区其余空闲会话并行发同一请求(各 toggleSyncMs 上限),回应成功的改成新代数,其余保持过期。 */
  async function syncIdleSessions({ ws, sessionId, name, enabled }, epoch, skipQuery) {
    const others = liveEntries({ sessionId, cwd: ws }).filter((e) => e?.idle && e.query && e.query !== skipQuery);
    await Promise.all(others.map(async (e) => {
      let req;
      try { req = Promise.resolve(e.query.toggleMcpServer(name, enabled)); } catch (err) { req = Promise.reject(err); }
      const ok = await raceTimeout(req.then(() => true, () => false), d.toggleSyncMs);
      if (ok === true) {
        if (epoch !== null) { try { e.markSynced?.(epoch); } catch { /* 改不了就保持过期 */ } }
        return;
      }
      console.warn('[native-catalog] 按工作区停用 / 启用后同步一个空闲会话没有成功;它的下一条消息会重开进程');
    }));
  }

  /** 写队列里执行一次停用 / 启用(方案 1.1 第 1–8 步)。成功返回接口 2.2 的 200 正文;回应之后要做的事放进 after。 */
  async function runToggle(job, after) {
    const { ws, sessionId, name, enabled } = job;
    const isPlugin = name.startsWith('plugin:');
    const store = await storeWithin(ws, readBudget(job.deadline));
    if (store === TIMEOUT) throw toggleTimeoutError();
    if (store.unreadable) throw new CatalogError('STORE_UNREADABLE');
    let doneBy = null; // 执行成功的会话:收尾时改成新代数,不再重发
    // 存档已是目标状态 → 不发请求,直接收尾(运行中会话可能与存档不一致,照样同步)
    if (store.disabled.includes(name) === enabled) {
      if (d.now() >= job.deadline) throw toggleTimeoutError();
      const entries = liveEntries({ sessionId, cwd: ws });
      const session = entries.find((e) => e?.idle && e.query); // 会话号对应的排第一
      let viaNeutral = !session;
      if (session) {
        const gone = () => !liveEntries({ sessionId, cwd: ws }).some((e) => e?.query === session.query);
        const r = await attemptToggle(session.query, { ...job, gone });
        if (r.ok) doneBy = session;
        else if (r.kind === 'timeout') {
          // 不关会话,最后回读一次。回应没到,不知道会话里的状态,不改它的代数(收尾时与其余空闲会话一起同步)
          if (!(await storeAtTarget(ws, name, enabled, readBudget(job.deadline)))) throw toggleTimeoutError();
        } else if (!isPlugin && (r.kind !== 'error' || SERVER_NOT_FOUND_RE.test(errText(r.err)))) {
          // 会话不认识它(开启后才加的)、途中退出、回应成功而存档没变:改走中和进程,整个请求只换一次
          viaNeutral = true;
        } else throw toggleError(r, isPlugin);
      } else if (isPlugin) {
        // 插件服务器在中和进程里 Server not found(E1),只能在会话里执行,不起进程
        throw new CatalogError('NEEDS_SESSION', entries.length ? TOGGLE_MSG.sessionsBusy : TOGGLE_MSG.needsSession);
      }
      if (viaNeutral) await toggleViaNeutral(job, after);
    }
    // 收尾(成功,第 7 步):这个工作区的 MCP 代数加一,所有现存进程的兼容键随即过期;执行者改成新代数;作废工具清单缓存
    let epoch = null;
    try { epoch = lookup.bumpMcpEpoch(ws); } catch { epoch = null; }
    if (!Number.isSafeInteger(epoch)) epoch = null;
    if (doneBy && epoch !== null) { try { doneBy.markSynced?.(epoch); } catch { /* 保持过期 */ } }
    invalidateTools(ws);
    after.push(() => syncIdleSessions(job, epoch, doneBy?.query));
    return { ok: true, name, cwd: ws, enabled };
  }

  /**
   * 在这个工作区停用(enabled:false)/ 启用(true)一个 MCP 服务器(接口 2.2)。成功 → { ok: true, name, cwd, enabled },
   * 表示命令行配置里这个工作区的停用名单已是目标状态(启用不代表连上);出错抛 CatalogError。
   * 总时限 toggleTimeoutMs(含排队);排队中到时的移出队列(504),队满 429。先回应,之后关中和进程、同步其余空闲会话,
   * 都结束后才放开队列。不动界面停用表、不 touch 全局换代戳、不清全局列表缓存。
   */
  // 进写队列的次序(r243 开发交回后定案第 4 条):排在最后的那个开关请求已进队或已退出时兑现,见 toggleMcpInWorkspace
  let toggleTurnTail = Promise.resolve();

  async function toggleMcpInWorkspace({ cwd, sessionId, name, enabled } = {}) {
    const deadline = d.now() + d.toggleTimeoutMs;
    if (typeof name !== 'string' || !TOGGLE_NAME_RE.test(name)) throw new CatalogError('INVALID_INPUT', 'MCP 服务器名不合规');
    if (cwd === undefined || cwd === null || cwd === '') throw new CatalogError('INVALID_INPUT', '缺少工作区路径(cwd)');
    // 按调用顺序进写队列:路径检查是异步的,各请求同时检查,谁先检查完不定;所以调用时(检查之前)就排定次序,检查通过的等前一个
    // 请求进了队列或已退出才进队,检查不通过的直接报错、不等。检查与等候都计入总时限,到时回 504(同排队中到时)并让出次序,
    // 前一个请求的路径检查卡住也不会让后面的一直等。报错先后不变:名字、cwd、enabled,之后才是队满 429 / 超时 504。
    const prevTurn = toggleTurnTail;
    let leaveTurn;
    const turnLeft = new Promise((resolve) => { leaveTurn = resolve; });
    toggleTurnTail = prevTurn.then(() => turnLeft);
    let ws;
    let acquiring;
    try {
      const c = await raceTimeout(checkCwd(cwd), deadline - d.now());
      if (c === TIMEOUT) throw toggleTimeoutError();
      if (!c.cwd) throw new CatalogError('INVALID_INPUT', '工作区路径不可用');
      if (!(await d.isTrusted(c.cwd))) throw notTrustedError(c.cwd); // r249a:未信任不能启停
      if (typeof enabled !== 'boolean') throw new CatalogError('INVALID_INPUT', 'enabled 必须是 true 或 false');
      if (await raceTimeout(prevTurn, deadline - d.now()) === TIMEOUT) throw toggleTimeoutError();
      ws = c.cwd;
      acquiring = writeLimiter.acquire(deadline); // 同步进队(或直接拿到名额),之后才轮到下一个请求进队
    } finally { leaveTurn(); }
    const release = await acquiring.catch((e) => {
      if (e?.code === 'BUSY') throw new CatalogError('BUSY', TOGGLE_MSG.busy);
      throw e?.code === 'CLI_TIMEOUT' ? toggleTimeoutError() : e;
    });
    const after = [];
    let result = null;
    let failure = null;
    try {
      result = await runToggle({ ws, sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null, name, enabled, deadline }, after);
    } catch (err) { failure = asCatalogError(err); }
    // 先回应:调用方在微任务里拿到结果;下一个宏任务起才关中和进程、同步其余会话,都结束后放开队列
    sleep(0).then(() => Promise.allSettled(after.map((fn) => Promise.resolve().then(fn)))).finally(release);
    if (failure) throw failure;
    return result;
  }

  /** 借这个工作区的运行中会话(不要求空闲,会话号对应的优先)读连接状态,上限 stateTimeoutMs;取不到(没有、超时、出错)→ null。 */
  async function liveServerStatus(ws, sessionId) {
    const q = findLive({ sessionId, cwd: ws });
    if (!q) return null;
    let req;
    try { req = Promise.resolve(q.mcpServerStatus()); } catch { return null; }
    const r = await raceTimeout(req.then((v) => v, () => null), d.stateTimeoutMs);
    return Array.isArray(r) ? r : null;
  }

  /**
   * 面板读这个工作区的 MCP 状态(接口 2.1)→ { cwd, live, disabled, servers, error }。不进写队列、不起任何命令行进程。
   * 停用名单一律读存档;servers = 存档里这个工作区 local 的名字 + <工作区>/.mcp.json 的名字,借到会话时并入会话给出的
   * (剔除 source 为 sdk 的),只取 scope 与连接状态。会话只提供连接状态,不决定开关的开合。存档读不出 → 200 带 error。
   */
  async function readWorkspaceMcpState({ cwd, sessionId } = {}) {
    if (cwd === undefined || cwd === null || cwd === '') throw new CatalogError('INVALID_INPUT', '缺少工作区路径(cwd)');
    const c = await checkCwd(cwd);
    if (!c.cwd) throw new CatalogError('INVALID_INPUT', '工作区路径不可用');
    const ws = c.cwd;
    // r249a:未信任时只读 .mcp.json 列名字(state:untrusted),不读运行状态、不起进程。r249b:名单改由 mcpjson-approval 的
    // readMcpjsonList 读(工作区起逐级向上、去 BOM、严格解析),与判定、提示行共用一份;解析不了的文件列在 unparsable,超过上限或读取出错的列在 unreadable。
    if (!(await d.isTrusted(ws))) {
      let list = { names: [], unparsable: [], unreadable: [] };
      try { list = await readMcpjsonList(ws); } catch { /* 读不出:空名单 */ }
      return {
        cwd: ws, live: false, disabled: [], servers: [], error: null, workspaceTrusted: false,
        mcpjson: { servers: list.names.map((name) => ({ name, state: 'untrusted' })), unparsable: list.unparsable, unreadable: list.unreadable },
      };
    }
    const [store, live] = await Promise.all([
      storeWithin(ws, d.stateTimeoutMs).then((s) => (s === TIMEOUT ? { unreadable: true } : s), () => ({ unreadable: true })),
      liveServerStatus(ws, typeof sessionId === 'string' && sessionId ? sessionId : null),
    ]);
    const liveByName = new Map();
    for (const s of live || []) {
      if (!s || typeof s.name !== 'string' || !s.name || s.source === 'sdk' || liveByName.has(s.name)) continue;
      liveByName.set(s.name, s);
    }
    const statusOf = (n) => (liveByName.has(n) && LIVE_STATUSES.has(liveByName.get(n).status) ? liveByName.get(n).status : 'unknown');
    const servers = [];
    const seen = new Set();
    const add = (n, scope) => {
      if (typeof n !== 'string' || !n || seen.has(n)) return;
      seen.add(n);
      servers.push({ name: n, scope, status: statusOf(n) });
    };
    if (!store.unreadable) {
      for (const n of store.localNames) add(n, 'local');
      for (const n of store.projectNames) add(n, 'project');
    }
    for (const [n, s] of liveByName) add(n, cleanText(s.scope) || null);
    return {
      cwd: ws,
      live: !!live,
      disabled: store.unreadable ? [] : [...new Set(store.disabled)],
      servers,
      error: store.unreadable ? { code: 'STORE_UNREADABLE', message: MESSAGES.STORE_UNREADABLE } : null,
      ...(store.projectMcpUnreadable ? { projectMcpUnreadable: true } : {}),
    };
  }

  // ── 失效、登记、退出 ────────────────────────────────────────────────────────────────────────────
  /** 按工作区停用 / 启用成功后调用:只作废工具清单缓存里这个工作区的条目(旧值保留,用作 stale 兜底),别的工作区不动。 */
  function invalidateTools(cwd) {
    if (typeof cwd !== 'string' || !cwd) return;
    const prefix = `${cwd}${KEY_SEP}`;
    for (const [k, e] of toolsCache) if (k.startsWith(prefix)) e.expired = true;
  }

  /** GUI 写操作之后调用:作废指纹与新鲜期(旧值保留,用作 stale 兜底);下一次请求按「有旧值」的流程重读。不传 cwd = 全部。 */
  function invalidateCatalog(cwd) {
    for (const [k, e] of catalog) if (!cwd || k === cwd) e.fp = null;
    if (!cwd) {
      for (const e of toolsCache.values()) e.expired = true;
      for (const e of pluginCache.values()) e.expired = true;
    }
  }

  /**
   * chat.js 注入(r230 方案 1.9):{ list, bumpMcpEpoch }。list({ sessionId, cwd }) → [{ sessionId, query, idle, markSynced(epoch) }]
   * (经 pickLiveQueries:会话号匹配的在前,只含同工作区且可借用的);bumpMcpEpoch(cwd) 把这个工作区的 MCP 代数加一并返回新值。
   * 缺的一项按「没有活会话 / 不记代数」处理。
   */
  function setLiveQueryLookup(fns) {
    lookup = {
      list: typeof fns?.list === 'function' ? fns.list : () => [],
      bumpMcpEpoch: typeof fns?.bumpMcpEpoch === 'function' ? fns.bumpMcpEpoch : () => null,
    };
  }
  /** 本模块起的、还没确认退出的命令行进程号(子代理监控面板据此排除它们写的会话登记)。 */
  function ownProbePids() { return new Set(ownPids.keys()); }
  /** 后端退出时同步结束全部取数进程(退出任务的「结束子进程」阶段)。 */
  function killAllProbes() { for (const pid of ownPids.keys()) { try { d.killTree(pid); } catch { /* 忽略 */ } } }

  return {
    readCommands, readAgents, readMcpTools, readPluginDetails,
    invalidateCatalog, setLiveQueryLookup, ownProbePids, killAllProbes,
    // 命令行配置只读与放行条目(r230;实例内供单测与之后的按工作区停用 / 启用复用,模块不另导出)
    readStoredMcpConfig, allowEntryFor,
    // MCP 服务器按工作区停用 / 启用与面板读状态(r230 接口 2.1、2.2);invalidateTools 只作废这个工作区的工具清单缓存
    toggleMcpInWorkspace, readWorkspaceMcpState, invalidateTools,
    // 只读状态,供单测断言并发与排队
    _stats: () => ({
      catalog: catalogLimiter.stats(), tools: toolsLimiter.stats(), plugin: pluginLimiter.stats(), write: writeLimiter.stats(), ownPids: ownPids.size,
    }),
  };
}

const defaultCatalog = createNativeCatalog();
export const readCommands = (args) => defaultCatalog.readCommands(args);
export const readAgents = (args) => defaultCatalog.readAgents(args);
export const readMcpTools = (args) => defaultCatalog.readMcpTools(args);
export const readPluginDetails = (name) => defaultCatalog.readPluginDetails(name);
export const toggleMcpInWorkspace = (args) => defaultCatalog.toggleMcpInWorkspace(args);
export const readWorkspaceMcpState = (args) => defaultCatalog.readWorkspaceMcpState(args);
export const invalidateCatalog = (cwd) => defaultCatalog.invalidateCatalog(cwd);
export const setLiveQueryLookup = (fns) => defaultCatalog.setLiveQueryLookup(fns);
export const ownProbePids = () => defaultCatalog.ownProbePids();
registerShutdownTask('native-catalog-probes', () => defaultCatalog.killAllProbes(), { phase: 'kill' });
