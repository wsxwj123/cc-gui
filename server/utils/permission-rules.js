// canUseTool 的 PermissionResult.updatedPermissions 构造(纯函数,单测覆盖:
// npm run test:permissions)。规则最终由 CLI 自己写入 ~/.claude/settings.json 的
// permissions.allow —— GUI 不直接改文件,与终端 CLI 天然互通(同一存储、同一写入方)。
import path, { dirname, extname } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';

/**
 * "始终允许" → 权限规则更新(r225 T6 改白名单)。命令行建议里只采用两类:
 *   addRules(behavior=allow):destination 统一改写 userSettings —— CLI 建议默认带 localSettings(项目 .claude/settings.local.json),
 *     与卡片"写入 ~/.claude/settings.json"的承诺不符,且设置→权限页只读全局,落项目级用户就看不到自己批过的规则;
 *   addDirectories:destination 固定 session(会话级目录授权;改成 userSettings 会把目录永久写进全局=越权),
 *     根目录、家目录及其上级不授权(同「授权此目录」,见 resolveDirAuthTarget)。
 * 其余类型一律丢弃:setMode 会顺带切换档位(方案 D1),replaceRules / removeRules 等不该由「始终允许」触发。
 * 采用后没有 addRules(没给建议,或建议只有 setMode / 目录)时按工具回落构造规则,保证「写入权限规则」名实相符:
 *   Bash     → 精确命令规则 Bash(<command>)(不自行做前缀泛化,泛化交给 SDK 建议)
 *   WebFetch → 域名规则 WebFetch(domain:<host>)
 *   其余     → 裸工具名(与旧"永远允许 <tool>"白名单语义一致)
 * destination=userSettings:写 ~/.claude/settings.json,跨会话、跨 GUI/终端生效。
 */
export function buildAlwaysAllowUpdates(toolName, input, suggestions, { home = homedir() } = {}) {
  const out = [];
  for (const s of Array.isArray(suggestions) ? suggestions : []) {
    if (s?.type === 'addRules' && s.behavior === 'allow' && Array.isArray(s.rules) && s.rules.length) {
      out.push({ ...s, destination: 'userSettings' });
    } else if (s?.type === 'addDirectories' && Array.isArray(s.directories)) {
      const dirs = s.directories.filter((d) => typeof d === 'string' && path.isAbsolute(d) && !dirAuthRefused(d, home));
      if (dirs.length) out.push({ ...s, directories: dirs, destination: 'session' });
    }
  }
  if (out.some((u) => u.type === 'addRules')) return out;
  const rule = { toolName };
  if (toolName === 'Bash') {
    const cmd = String(input?.command || '').trim();
    if (cmd) rule.ruleContent = cmd;
  } else if (toolName === 'WebFetch') {
    try { rule.ruleContent = 'domain:' + new URL(String(input?.url)).hostname; } catch {}
  }
  return [{ type: 'addRules', rules: [rule], behavior: 'allow', destination: 'userSettings' }, ...out];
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
