// r249a 起命令行与起 git 的统一入口(方案 1.2 与主会话定稿补充第 1 条)。
// · 命令行:开发包会话(cliQuery)、子进程(cliSpawnOptions,由 chat.js 的 claudeSpawn 调)、伪终端(assertCliCwd)一律要求工作目录
//   已信任或属 CC-GUI 自有目录,不分设置来源与 strictMcpConfig(主会话定稿补充第 1 条:标记实验没覆盖 git 过滤器,未信任目录里
//   一律不起);不给工作目录的一律放到 CC-GUI 自有空目录起,不在后端当前目录或家目录起。唯一例外是信任探测子命令
//   `workspace-trust --json`,由 workspace-trust.js 直接起(2.1.341 起它不执行目录里的东西)。
// · 这里的检查是同步的,只认本次运行已判定过的结果(isTrustedSync)。要在工作区里起内部进程的调用方(回退校验、文件还原的续接
//   进程)先 await workspaceTrustGate(cwd):未信任时回 403,已信任时顺带把判定写进缓存,同步检查随之放行。
// · git:gitIn(cwd, args)。不执行仓库配置(fsmonitor、过滤器、diff 驱动)的只读子命令随时可跑,其余要求工作区已信任。
// tests/unit/check-r249a-launch-gate-scan.mjs 扫描绕过这两个入口的直接调用。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { isTrustedSync, isWorkspaceTrusted, notTrustedBody } from './workspace-trust.js';
import { ownEmptyDir } from '../utils/own-empty-dir.js';

const execFileP = promisify(execFile);

/** 未信任时抛出的错误:code = WORKSPACE_NOT_TRUSTED,status 403,body 为统一返回体。 */
export function notTrustedError(cwd) {
  const body = notTrustedBody(null, { directory: typeof cwd === 'string' ? cwd : null });
  return Object.assign(new Error(body.error), { code: 'WORKSPACE_NOT_TRUSTED', status: 403, body });
}

// CC-GUI 自有空目录(~/.claude-gui/native-catalog,0700、不是链接、属主是本人;与清单进程的中立目录同一个)。实现在
// utils/own-empty-dir.js(底层模块直接导入它,避免循环导入),这里转出,路由与单测照旧从统一入口取。
export { ownEmptyDir };

const realOrNull = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
};
/**
 * 属 CC-GUI 自有目录:~/.claude-gui 之下,或 CC-GUI 在系统临时目录里自建的两处(整理摘要 cgui-compact、官方能力查询
 * cgui-official-query;后者见 utils/cli-official.js)。按真实路径比较。
 */
export function isOwnDir(cwd) {
  const real = typeof cwd === 'string' && cwd ? realOrNull(cwd) : null;
  if (!real) return false;
  const roots = [path.join(os.homedir(), '.claude-gui')];
  const tmp = realOrNull(os.tmpdir());
  if (tmp) roots.push(path.join(tmp, 'cgui-compact'), path.join(tmp, 'cgui-official-query'));
  return roots.some((r) => { const rr = realOrNull(r); return !!rr && inside(real, rr); });
}

/** 起命令行前的同步检查:工作目录已信任(本次运行已判定过)或属 CC-GUI 自有目录,否则抛 WORKSPACE_NOT_TRUSTED。 */
export function assertCliCwd(cwd) {
  if (isOwnDir(cwd) || isTrustedSync(cwd)) return;
  throw notTrustedError(cwd);
}

/** 开发包会话的统一入口:没给 cwd 时放到 CC-GUI 自有空目录;工作目录未信任且不属 CC-GUI 自有目录时抛 WORKSPACE_NOT_TRUSTED。 */
export function cliQuery(params, queryImpl = sdkQuery) {
  const options = { ...(params?.options || {}) };
  if (!options.cwd) options.cwd = ownEmptyDir();
  assertCliCwd(options.cwd);
  return queryImpl({ ...params, options });
}

/** 子进程方式起命令行的选项检查(chat.js 的 claudeSpawn 第一步调用):没给 cwd 时放到 CC-GUI 自有空目录。 */
export function cliSpawnOptions(opts) {
  const o = { ...(opts || {}) };
  if (!o.cwd) o.cwd = ownEmptyDir();
  assertCliCwd(o.cwd);
  return o;
}

// 不执行仓库配置的子命令(方案第 0 节实测:status、diff、ls-files、checkout、add 会执行 fsmonitor 或过滤器;以下不会)。
const SAFE_GIT = new Set(['rev-parse', 'branch', 'symbolic-ref', 'log', 'rev-list']);
// log 带出补丁或统计时会跑 diff 驱动 / textconv,不算安全
const LOG_DIFF_OPT = /^(-p|-u|--patch|--stat|--numstat|--shortstat|--dirstat|--summary|--raw|--name-only|--name-status|--textconv|--ext-diff|--check|-G|-S|--word-diff|--color-words|--cc|-c|-m|--follow)/;
/** args(不含 -C <目录>)是否只跑不执行仓库配置的子命令。前置的 `-c 键=值` 跳过。 */
export function isSafeGitArgs(args) {
  if (!Array.isArray(args)) return false;
  let i = 0;
  while (args[i] === '-c' && i + 1 < args.length) i += 2;
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === 'worktree') return rest[0] === 'list';
  if (!SAFE_GIT.has(sub)) return false;
  if (sub === 'log') return !rest.some((a) => LOG_DIFF_OPT.test(String(a)));
  return true;
}

/** git 的统一入口:git -C <cwd> <args>。不安全的子命令要求 cwd 已信任,否则抛 WORKSPACE_NOT_TRUSTED。返回 { stdout, stderr }。 */
export async function gitIn(cwd, args, opts = {}) {
  if (!isSafeGitArgs(args) && !(await isWorkspaceTrusted(cwd))) throw notTrustedError(cwd);
  return execFileP('git', ['-C', cwd, ...args], opts);
}
