// r241(NAT-8b):后台代理(`claude --bg`)经 `--settings` 挂的权限钩子配置,与「接受编辑」档派发前的钩子开关检查。
// 只依赖 node 内置模块、不 import 路由,单测直接引用(tests/unit/check-r241-bg-hook.mjs)。
import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';

// 命令行给钩子的时限(秒)与钩子脚本自己等卡的上限(毫秒)。钩子被命令行按时限杀掉时,PreToolUse 按出错处理、工具照常执行
// (r241 方案 1.4 实测,`|| exit 2` 也兜不住),所以脚本必须先到点自行拒绝:余量 600 − 295 = 305 秒,单测钉住不少于 300 秒。
export const BG_HOOK_TIMEOUT_S = 600;
export const BG_HOOK_WAIT_MAX_MS = 295_000;

/** 等卡时限只许缩短(CGUI_HOOK_TIMEOUT_MS 用来在测试里缩短):认不出或不为正的值按上限,超过上限按上限。 */
export function bgHookWaitMs(raw) {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n > 0 ? Math.min(n, BG_HOOK_WAIT_MAX_MS) : BG_HOOK_WAIT_MAX_MS;
}

// 钩子命令是交给 shell 执行的字符串,路径带空格(如 "/…/claude gui/…")必须自己引。
function shellQuote(s, platform) {
  const v = String(s);
  return platform === 'win32' ? `"${v.replace(/"/g, '""')}"` : `'${v.replace(/'/g, "'\\''")}'`;
}

/**
 * 按档位生成钩子配置,返回 { file, text }(file 由内容算出,可以先计入命令行长度预算,检查都过了再由 writeBgHookSettings 落盘)。
 * - 三档都挂 PreToolUse(matcher Bash|PowerShell,r241 安全审计重要 3):派发后档位会变(规划档批准计划之后、用户在终端接管后 Shift+Tab),
 *   派发时不是「接受编辑」档的代理也可能进入这一档,原生对 rm 一族直接执行。钩子脚本按输入里的 permission_mode 决定是否判定:
 *   逐步确认、规划、不打扰档不判定,交给命令行自己询问或拒绝;接受编辑、放任、自动档以及没报档、认不出的档位都按执行前检查判据
 *   拦下问人(见钩子脚本的 CLI_ASKS_MODES)。
 * - default / plan 另挂 PermissionRequest(matcher *)。原生本来就询问,钩子把询问转成界面上的后台代理卡。
 * 命令外包 `|| exit 2`:node 或脚本不存在时退出码为 127 / 1,不包装时命令行照常执行工具(1.4 实测);包装后一律转成 2,命令行按拦下处理。
 * Windows 上命令行用哪个 shell 跑钩子未实测,引号与包装写法列为发版前兼容审查阻断项。
 * 文件按内容取名:同名即同内容。不同档位、端口、node 与脚本路径各用各的文件,并发派发、多个 cc-gui 实例互不覆盖
 * (共用一个文件时,后一次派发会把前一个还没读到配置的代理换成别的档位的钩子)。
 */
// r249b:disabledMcpjsonServers(工作区 .mcp.json 里未批准、已拒绝的服务器名)非空时并进同一个设置对象,文件名随内容变;为空时内容与改动前逐字相同。
// 只去掉非字符串:空字符串也是 .mcp.json 里合法的服务器名,与会话、/context 一致照样拦(安全审计建议 2)。
export function bgHookSettings({ mode, port, node, script, waitMs, dir, platform = process.platform, disabledMcpjsonServers = [] }) {
  const command = `${shellQuote(node, platform)} ${shellQuote(script, platform)} ${Number(port) || 6677} ${bgHookWaitMs(waitMs)} || exit 2`;
  const entry = { type: 'command', command, timeout: BG_HOOK_TIMEOUT_S };
  const withPermissionRequest = mode !== 'acceptEdits';
  const hooks = { PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [entry] }] };
  if (withPermissionRequest) hooks.PermissionRequest = [{ matcher: '*', hooks: [entry] }];
  const off = Array.isArray(disabledMcpjsonServers) ? disabledMcpjsonServers.filter((n) => typeof n === 'string') : [];
  const text = JSON.stringify({ hooks, ...(off.length ? { disabledMcpjsonServers: off } : {}) }, null, 2);
  const digest = createHash('sha256').update(text).digest('hex').slice(0, 16);
  return { file: join(dir, `bg-hook-${withPermissionRequest ? 'permissionrequest' : 'pretooluse'}-${digest}.settings.json`), text };
}

/**
 * r260(R249-16):后台派发在工作区 .mcp.json 名单读不全时使用的持久化空 MCP 配置文件规格,返回 { file, text }。
 * 路径按内容哈希命名且不以 '{' 开头,绕开 Windows 路径下的 jsonArgsToTempFiles 临时替换与派发进程退出早删;
 * 可直接交给 writeBgHookSettings 原子独占(0600)落盘且幂等,并在落盘前计入命令行长度预算。
 */
export function emptyMcpConfigSpec(dir) {
  const text = '{"mcpServers":{}}';
  const digest = createHash('sha256').update(text).digest('hex').slice(0, 16);
  return { file: join(dir, `bg-empty-mcp-${digest}.json`), text };
}

/**
 * 落盘 bgHookSettings 的结果。已有同名文件且内容相同就不重写(重写会先截断,正在启动的代理可能读到半截);否则写临时文件再改名。
 * r249b(安全审计建议 1):文件可能带 MCP 拦截名单,临时文件独占创建(wx)、权限 0600,名字带随机数(同一毫秒并发派发不撞名);
 * 写不出时抛错,调用方取消派发、不起命令行。
 */
export async function writeBgHookSettings({ file, text }) {
  await mkdir(dirname(file), { recursive: true });
  try { if (await readFile(file, 'utf-8') === text) return file; } catch { /* 不存在或读不了:重写 */ }
  const tmp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, text, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
    await rename(tmp, file);
  } catch (e) {
    if (e?.code !== 'EEXIST') await unlink(tmp).catch(() => {}); // EEXIST:那份文件不是这次建的,不删
    throw e;
  }
  return file;
}

/** 命令行托管设置文件的位置(官方文档的路径;Windows 未在真机核对,列入发版前兼容审查)。 */
export function managedSettingsPath(platform = process.platform, env = process.env) {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  if (platform === 'win32') {
    const pf = env?.ProgramFiles
      || env?.PROGRAMFILES
      || (env && Object.entries(env).find(([k, v]) => k.toLowerCase() === 'programfiles' && typeof v === 'string' && v)?.[1])
      || 'C:\\Program Files';
    return `${pf}\\ClaudeCode\\managed-settings.json`;
  }
  return '/etc/claude-code/managed-settings.json';
}

// 读一层设置:不存在返回 null;空文件按空设置;读不了或不是 JSON 对象返回 'unreadable'。只取开关,不记录内容。
async function readSettingsLayer(file) {
  let raw;
  try { raw = await readFile(file, 'utf-8'); }
  catch (e) { return e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? null : 'unreadable'; }
  if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
  if (!raw.trim()) return null;
  try {
    const j = JSON.parse(raw);
    return j && typeof j === 'object' && !Array.isArray(j) ? j : 'unreadable';
  } catch { return 'unreadable'; }
}

/**
 * 「接受编辑」档派发前:设置里把钩子关了时 PreToolUse 钩子根本不运行,`|| exit 2` 也无效,删除会直接执行(1.4 实测)。
 * 读托管、用户(~/.claude 与 CLAUDE_CONFIG_DIR 指的目录)、项目、项目本地四层设置:任何一层 disableAllHooks 为 true、
 * 托管层 allowManagedHooksOnly 为 true,或文件读不懂,返回一句原因;都没有返回 null。
 * 已知局限:派发之后才关钩子、经 MDM 下发的托管设置,这里看不到。
 */
export async function hooksOffReason({ cwd, home, env = process.env, platform = process.platform, managedFile = managedSettingsPath(platform, env) }) {
  const userFiles = [join(home, '.claude', 'settings.json')];
  if (typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR) {
    const alt = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
    if (alt !== userFiles[0]) userFiles.push(alt);
  }
  const layers = [
    { label: '托管设置', file: managedFile, managed: true },
    ...userFiles.map((file) => ({ label: '用户设置', file })),
    { label: '项目设置', file: join(cwd, '.claude', 'settings.json') },
    { label: '项目本地设置', file: join(cwd, '.claude', 'settings.local.json') },
  ];
  for (const { label, file, managed } of layers) {
    const s = await readSettingsLayer(file);
    if (s === null) continue;
    if (s === 'unreadable') return `${label} ${file} 读不懂`;
    if (s.disableAllHooks === true) return `${label} ${file} 里 disableAllHooks 为 true`;
    if (managed && s.allowManagedHooksOnly === true) return `${label} ${file} 里 allowManagedHooksOnly 为 true`;
  }
  return null;
}
