// canUseTool 的 PermissionResult.updatedPermissions 构造(纯函数,单测覆盖:
// npm run test:permissions)。规则最终由 CLI 自己写入 ~/.claude/settings.json 的
// permissions.allow —— GUI 不直接改文件,与终端 CLI 天然互通(同一存储、同一写入方)。
import path, { dirname, extname } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';

/**
 * "始终允许" → 权限规则更新(r225 T6 改白名单;9.10 第 20c 条收窄)。命令行建议里只采用 addRules(behavior=allow):
 *   destination 统一改写 userSettings —— CLI 建议默认带 localSettings(项目 .claude/settings.local.json),
 *   与卡片"写入 ~/.claude/settings.json"的承诺不符,且设置→权限页只读全局,落项目级用户就看不到自己批过的规则。
 *   其中文件类、命令类工具不带内容的规则(整个工具放行)丢掉。
 * 其余类型一律丢弃:setMode 会顺带切换档位(方案 D1);addDirectories 不再顺带回传(目录授权只走「授权此目录」,卡上看得见);
 * replaceRules / removeRules 等不该由「始终允许」触发。
 * 采用后没有 addRules 时按工具回落构造规则,只针对这一次调用的内容:
 *   Bash / PowerShell → 精确命令规则 <工具>(<command>);命令含 *(规则里是通配)不写
 *   WebFetch          → 域名规则 WebFetch(domain:<host>)
 *   写文件类(Write / Edit / MultiEdit / NotebookEdit)→ 这个文件的路径规则 Edit(//<规范化后的绝对路径>)
 *     (命令行按 Edit 规则判所有写文件工具;// 开头 = 文件系统绝对路径;2.1.334 实测见 9.10 第 20c 条);
 *     路径是已存在的目录、根目录、家目录或家目录的上级时不写(目录规则放行整棵子树);给出的路径以 ~ 开头时不写(第 30 条 d 项);首尾带空白(JS trim 会去掉的字符)时不写(r227)
 *   读文件类(Read / Glob / Grep / LS / NotebookRead)→ 不写
 *   其余(MCP、WebSearch 等非文件、非命令类工具)→ 工具名
 * 算不出规则返回 [](调用方据此不给「始终允许」)。destination=userSettings:写 ~/.claude/settings.json,跨会话、跨 GUI/终端生效。
 */
export function buildAlwaysAllowUpdates(toolName, input, suggestions, { cwd = null, home = homedir(), pathApi = path, fsApi = DEFAULT_FS, platform = process.platform } = {}) {
  const out = [];
  for (const s of Array.isArray(suggestions) ? suggestions : []) {
    if (s?.type !== 'addRules' || s.behavior !== 'allow' || !Array.isArray(s.rules)) continue;
    const rules = s.rules.filter((r) => r && typeof r.toolName === 'string' && r.toolName
      && ((typeof r.ruleContent === 'string' && r.ruleContent) || !CONTENT_REQUIRED_TOOLS.has(r.toolName)));
    if (rules.length) out.push({ ...s, rules, destination: 'userSettings' });
  }
  if (out.length) return out;
  const rule = fallbackAlwaysRule(toolName, input, { cwd, home, pathApi, fsApi, platform });
  return rule ? [{ type: 'addRules', rules: [rule], behavior: 'allow', destination: 'userSettings' }] : [];
}

const WRITE_RULE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const READ_FILE_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const COMMAND_RULE_TOOLS = new Set(['Bash', 'PowerShell']);
const CONTENT_REQUIRED_TOOLS = new Set([...WRITE_RULE_TOOLS, ...READ_FILE_TOOLS, ...COMMAND_RULE_TOOLS]);
// 路径规则按 gitignore 写法匹配:* ? [ ] \ { } 会被当通配或转义,结尾空白会被去掉 —— 含这些的路径不写规则(不给「始终允许」)。
const UNSAFE_RULE_PATH_CHARS = /[*?[\]\\{}]|\s$/;
function hasControlChar(s) {
  for (let i = 0; i < s.length; i += 1) { const c = s.charCodeAt(i); if (c < 32 || c === 127) return true; }
  return false;
}
function isExistingDir(p, fsApi) {
  try { return fsApi.statSync(p).isDirectory(); } catch { return false; }
}
function fallbackAlwaysRule(toolName, input, { cwd, home, pathApi, fsApi, platform }) {
  if (typeof toolName !== 'string' || !toolName) return null;
  if (COMMAND_RULE_TOOLS.has(toolName)) {
    const cmd = typeof input?.command === 'string' ? input.command.trim() : '';
    return cmd && !cmd.includes('*') ? { toolName, ruleContent: cmd } : null;
  }
  if (toolName === 'WebFetch') {
    try { const host = new URL(String(input?.url)).hostname; return host ? { toolName, ruleContent: 'domain:' + host } : null; } catch { return null; }
  }
  if (WRITE_RULE_TOOLS.has(toolName)) {
    // Windows 上路径规则的写法没有实测过:不写(发版前 Windows 兼容审查实测后再开)。
    if (platform === 'win32' || pathApi.sep === '\\') return null;
    const raw = input && typeof input === 'object' ? (input.file_path ?? input.notebook_path) : null;
    if (typeof raw !== 'string' || !raw) return null;
    // 第 30 条 d 项:~ 开头的路径命令行按家目录展开,这里按工作目录解析会得出与实际写入位置不符的规则(如 Edit(//<工作区>/~/x.txt)),
    // 不写规则(卡片不给「始终允许」)。
    if (raw.startsWith('~')) return null;
    // r227:路径首尾带空白时不写(卡片不给「始终允许」):命令行展开路径时会先 trim,按原样解析得出的规则可能与实际写入位置不符。
    if (raw !== raw.trim()) return null;
    const base = typeof cwd === 'string' && pathApi.isAbsolute(cwd) ? cwd : null;
    if (!pathApi.isAbsolute(raw) && !base) return null;
    const given = base ? pathApi.resolve(base, raw) : pathApi.resolve(raw);
    const abs = realpathNearest(given, pathApi, fsApi.realpathSync);
    if (!pathApi.isAbsolute(abs) || abs === pathApi.parse(abs).root || UNSAFE_RULE_PATH_CHARS.test(abs) || hasControlChar(abs)) return null;
    // 第 20c 条追加:路径规则按 gitignore 匹配,目录会放行整棵子树 —— 给出的或解析后的路径是已存在的目录,或其一是根目录、家目录、
    // 家目录的上级(判定与「授权此目录」拒绝整体授权的同一个,大小写处理相同),都不写规则。
    if (isExistingDir(given, fsApi) || isExistingDir(abs, fsApi)) return null;
    if (dirAuthRefused(given, home, pathApi, fsApi, platform) || dirAuthRefused(abs, home, pathApi, fsApi, platform)) return null;
    return { toolName: 'Edit', ruleContent: `/${abs}` };
  }
  if (READ_FILE_TOOLS.has(toolName)) return null;
  return { toolName };
}

/** 规则的显示写法(卡片「将写入权限规则」用):<工具>(<内容>),没有内容时只有工具名。 */
export function formatPermissionRule(rule) {
  if (!rule || typeof rule.toolName !== 'string') return '';
  return typeof rule.ruleContent === 'string' && rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName;
}

/**
 * 越界路径(blockedPath)→ 目录授权更新。
 * blockedPath 可能是文件也可能是目录:带扩展名视为文件取其父目录,否则视为目录本身
 * (isDir 由调用方按 statSync 传入,单测可直接注入,不依赖真实文件系统)。
 * permanent=true → userSettings(持久写 settings.json 的 additionalDirectories);
 * 否则 session(仅当前 SDK 会话内有效,进程结束即失效)。
 */
export function buildDirAuthUpdates(blockedPath, { permanent = false, isDir = null } = {}) {
  const p = String(blockedPath || '');
  if (!p) return [];
  const asDir = isDir === null ? extname(p) === '' : !!isDir;
  const dir = asDir ? p : dirname(p);
  return [{ type: 'addDirectories', directories: [dir], destination: permanent ? 'userSettings' : 'session' }];
}

// ── r225 安全修复三:「授权此目录」授权的目录要规范、看得见,不能是根目录或家目录 ────────────────────────
const WRITE_FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// realpathSync.native:macOS 上返回磁盘上的真实大小写(/users → /Users),规范化后的目录与家目录才比得准。
const DEFAULT_FS = { realpathSync: realpathSync.native, statSync };

// 存在的最近一级取真实路径(解开软链接),再接上不存在的那几级;整条都取不到真实路径时原样返回。
function realpathNearest(p, pathApi, realpath) {
  const tail = [];
  for (let cur = p; ;) {
    try { const r = realpath(cur); return tail.length ? pathApi.join(r, ...tail.reverse()) : r; } catch {}
    const parent = pathApi.dirname(cur);
    if (parent === cur) return p;
    tail.push(pathApi.basename(cur));
    cur = parent;
  }
}

/**
 * 不允许整体授权的目录:文件系统根目录(含 Windows 盘根、UNC 共享根);给了 home 时再加家目录本身与家目录的任何上级
 * (/Users、/home、Windows 的 Users 目录等)。「d 是家目录或其上级」按 relative(d, home) 不是 .. 起头、也不是绝对路径来判。
 * 先 resolve 再比;Windows 不分大小写。其他顶层目录(/etc、/tmp、/opt 等)不另拦。服务端拒绝与卡片按钮不可点都以它为准。
 */
export function isRootHomeOrAncestor(dir, home, pathApi = path, platform = process.platform) {
  if (typeof dir !== 'string' || !dir) return true;
  // Windows 与 macOS 的默认文件系统不分大小写(/users 就是 /Users):这两个平台比较时忽略大小写;遇到区分大小写的卷只会多拒绝、
  // 退回「仅本次允许」,方向偏严。其余平台按原样比。
  const ci = pathApi.sep === '\\' || platform === 'win32' || platform === 'darwin';
  const fold = (p) => (ci ? p.toLowerCase() : p);
  const d = fold(pathApi.resolve(dir));
  if (fold(pathApi.parse(d).root) === d) return true;
  if (typeof home !== 'string' || !home) return false;
  const rel = pathApi.relative(d, fold(pathApi.resolve(home)));
  return rel !== '..' && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel);
}

/**
 * 「授权此目录」要授权的目录。优先用命令行建议里 addDirectories 的目录;没有时按越界路径推:相对路径按会话工作目录解析,
 * 写文件类工具一律取所在目录(不按扩展名猜),其余工具是已存在的目录取它本身、否则取所在目录,再取存在的最近一级的真实路径。
 * 任一目录(原样或解开软链接后)是根目录、家目录或家目录的上级 → refused(不允许整体授权);推不出目录同样 refused。
 * fsApi / pathApi / platform 可注入(单测用 path.win32 测盘根、用 platform 测大小写)。返回 { dirs, refused }。
 */
export function resolveDirAuthTarget({ blockedPath, toolName, cwd, suggestions, home, pathApi = path, fsApi = DEFAULT_FS, platform = process.platform } = {}) {
  const real = (p) => realpathNearest(pathApi.resolve(p), pathApi, fsApi.realpathSync);
  let dirs = [];
  for (const s of Array.isArray(suggestions) ? suggestions : []) {
    if (s?.type !== 'addDirectories' || !Array.isArray(s.directories)) continue;
    for (const d of s.directories) if (typeof d === 'string' && pathApi.isAbsolute(d) && !dirs.includes(d)) dirs.push(d);
  }
  if (!dirs.length) {
    const raw = typeof blockedPath === 'string' ? blockedPath : '';
    const base = typeof cwd === 'string' && pathApi.isAbsolute(cwd) ? cwd : null;
    if (!raw || (!pathApi.isAbsolute(raw) && !base)) return { dirs: [], refused: true };
    const abs = base ? pathApi.resolve(base, raw) : pathApi.resolve(raw);
    let isDir = false;
    if (!WRITE_FILE_TOOLS.has(toolName)) { try { isDir = fsApi.statSync(abs).isDirectory(); } catch {} }
    dirs = [real(isDir ? abs : pathApi.dirname(abs))];
  }
  return { dirs, refused: dirs.some((d) => dirAuthRefused(d, home, pathApi, fsApi, platform)) };
}

// 目录(原样或解开软链接后)是根目录、家目录或家目录的上级 → 不允许整体授权。家目录同样比原样与真实路径(取不到真实路径时用 resolve)两种写法。
function dirAuthRefused(d, home, pathApi = path, fsApi = DEFAULT_FS, platform = process.platform) {
  const real = (p) => realpathNearest(pathApi.resolve(p), pathApi, fsApi.realpathSync);
  const homes = typeof home === 'string' && home ? [home, real(home)] : [null];
  return [d, real(d)].some((x) => homes.some((h) => isRootHomeOrAncestor(x, h, pathApi, platform)));
}

// ── r241(R225-1):命令行报的 blockedPath 是否落在命令行当前的工作目录集合内 ────────────────────────────────
/**
 * 路径 p 是否落在目录集合 dirs 里的某一个之内(含目录本身)。规范化与「授权此目录」(resolveDirAuthTarget)同一套:相对路径按 cwd 解析,
 * resolve 去掉 . 与 ..,存在的最近一级取真实路径(解开软链接,不存在的几级原样接上);目录比原样与真实路径两种写法(目录本身可能是软链接)。
 * 按路径分隔符边界比较(/ws 不含 /ws2);macOS 与 Windows 忽略大小写(同 isRootHomeOrAncestor),其余平台按原样比。
 * 推不出(p 不是非空字符串、相对路径又没有绝对的 cwd、dirs 不是数组)返回 false,调用方按越界处理;dirs 里不是绝对路径的项跳过。
 * fsApi / pathApi / platform 可注入(单测用 path.win32 测盘符与 UNC)。
 * 签名:isPathInsideDirs(p: string, dirs: string[], opts?: { cwd?, pathApi?, fsApi?, platform? }) => boolean。
 */
export function isPathInsideDirs(p, dirs, { cwd = null, pathApi = path, fsApi = DEFAULT_FS, platform = process.platform } = {}) {
  if (typeof p !== 'string' || !p || !Array.isArray(dirs)) return false;
  const base = typeof cwd === 'string' && pathApi.isAbsolute(cwd) ? cwd : null;
  if (!pathApi.isAbsolute(p) && !base) return false;
  const ci = pathApi.sep === '\\' || platform === 'win32' || platform === 'darwin';
  const fold = (s) => (ci ? s.toLowerCase() : s);
  const real = (x) => realpathNearest(pathApi.resolve(x), pathApi, fsApi.realpathSync);
  const target = fold(real(base ? pathApi.resolve(base, p) : p));
  const contains = (dir) => {
    const rel = pathApi.relative(fold(dir), target);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel));
  };
  return dirs.some((d) => typeof d === 'string' && d && pathApi.isAbsolute(d) && [pathApi.resolve(d), real(d)].some(contains));
}
