// canUseTool 的 PermissionResult.updatedPermissions 构造(纯函数,单测覆盖:
// npm run test:permissions)。规则最终由 CLI 自己写入 ~/.claude/settings.json 的
// permissions.allow —— GUI 不直接改文件,与终端 CLI 天然互通(同一存储、同一写入方)。
import path, { dirname, extname } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isDangerousCommand, isNarrowConfirmCommand } from './perm-shared.js';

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
  const ruleOpts = { cwd, home, pathApi, fsApi, platform };
  const out = [];
  for (const s of Array.isArray(suggestions) ? suggestions : []) {
    if (s?.type !== 'addRules' || s.behavior !== 'allow' || !Array.isArray(s.rules)) continue;
    const rules = s.rules.filter((r) => isSafeAlwaysAllowRule(r, ruleOpts));
    if (rules.length) out.push({ ...s, rules, destination: 'userSettings' });
  }
  if (out.length) return out;
  const rule = fallbackAlwaysRule(toolName, input, ruleOpts);
  return rule && isSafeAlwaysAllowRule(rule, ruleOpts)
    ? [{ type: 'addRules', rules: [rule], behavior: 'allow', destination: 'userSettings' }]
    : [];
}

const WRITE_RULE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const READ_FILE_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const FILE_RULE_TOOLS = new Set([...WRITE_RULE_TOOLS, ...READ_FILE_TOOLS]);
const COMMAND_RULE_TOOLS = new Set(['Bash', 'PowerShell']);
const CONTENT_REQUIRED_TOOLS = new Set([...FILE_RULE_TOOLS, ...COMMAND_RULE_TOOLS, 'WebFetch']);
const SAFE_TOOL_NAME_RE = /^[A-Za-z0-9_.:-]+$/;
const PROTECTED_SETTINGS_BASENAME_RE = /^settings(\..+)?\.json$/i;
const GLOB_META_RE = /[*?[\]{}]/;
// Runner / Shell / 解释器 / 任意命令执行器：作为 Bash/PowerShell `:*` 前缀规则首词时一律拒绝（即使带参数，防止前缀放行任意子命令或代码执行；精确命令不受影响）。
const RUNNER_OR_SHELL_PREFIX_WORDS = new Set([
  '.', 'env', 'nohup', 'exec', 'command', 'builtin', 'nice', 'renice', 'time', 'timeout',
  'setsid', 'busybox', 'stdbuf', 'coproc', 'noglob', 'caffeinate',
  'sudo', 'su', 'doas',
  'sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'fish', 'csh', 'tcsh',
  'cmd', 'powershell', 'pwsh', 'osascript',
  'python', 'python3', 'node', 'deno', 'bun', 'perl', 'ruby', 'php', 'lua',
  'awk', 'gawk', 'mawk', 'sed', 'find', 'xargs',
  'npx', 'uvx', 'bunx', 'pnpx',
  'eval', 'source',
]);
// 版本化脚本解释器（如 python3.11、python2、ruby3.3、node20、php8.2 等）：同样一律拒绝 `:*` 前缀规则。
const VERSIONED_INTERPRETER_RE = /^(?:python|ruby|perl|php|node|deno|bun|lua)\d+(?:\.\d+)*$/;
// Shell 保留字/语法引导词：不得作为 `:*` 前缀首词。
const SHELL_RESERVED_FIRST_WORDS = new Set([
  '!', '{', '}', '[', '[[', 'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select', 'function',
]);
// 高危裸前缀词头：仅单词形态 `Bash(<cmd>:*)` 时一律拒绝（避免覆盖全部子命令/包管理/网络下载/文件破坏）。
const UNSAFE_BARE_PREFIX_WORDS = new Set([
  ...RUNNER_OR_SHELL_PREFIX_WORDS,
  'git', 'npm', 'pnpm', 'yarn', 'pip', 'pip3', 'uv', 'brew',
  'curl', 'wget',
  'chmod', 'chown', 'chgrp', 'dd', 'mv', 'cp', 'rm', 'rmdir', 'del', 'erase', 'rd', 'tee', 'ln',
  'tar', 'rsync', 'ssh', 'scp', 'docker', 'kubectl', 'make',
]);
const SHELL_PREFIX_META_RE = /[;|&`<>]|\$\(/;
const ENV_ASSIGN_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
// 路径规则按 gitignore 写法匹配:* ? [ ] \ { } 会被当通配或转义,结尾空白会被去掉 —— 含这些的路径不写规则(不给「始终允许」)。
const UNSAFE_RULE_PATH_CHARS = /[*?[\]\\{}]|\s$/;
function hasControlChar(s) {
  for (let i = 0; i < s.length; i += 1) { const c = s.charCodeAt(i); if (c < 32 || c === 127) return true; }
  return false;
}
function hasBalancedParens(s) {
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}
function parsePermissionRuleSpec(rule) {
  if (typeof rule === 'string') {
    const trimmed = rule.trim();
    if (!trimmed || trimmed !== rule || hasControlChar(trimmed)) return null;
    const openIdx = trimmed.indexOf('(');
    const closeIdx = trimmed.indexOf(')');
    if (openIdx === -1 && closeIdx === -1) {
      if (!SAFE_TOOL_NAME_RE.test(trimmed)) return null;
      return { toolName: trimmed, ruleContent: '', hasParens: false };
    }
    if (openIdx <= 0 || !trimmed.endsWith(')')) return null;
    const toolName = trimmed.slice(0, openIdx);
    if (!SAFE_TOOL_NAME_RE.test(toolName)) return null;
    let depth = 0;
    for (let i = openIdx; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth < 0) return null;
        if (depth === 0 && i !== trimmed.length - 1) return null;
      }
    }
    if (depth !== 0) return null;
    const ruleContent = trimmed.slice(openIdx + 1, -1);
    return { toolName, ruleContent, hasParens: true };
  }
  if (rule && typeof rule === 'object' && !Array.isArray(rule)) {
    const toolName = typeof rule.toolName === 'string' ? rule.toolName : '';
    if (!toolName || hasControlChar(toolName) || !SAFE_TOOL_NAME_RE.test(toolName)) return null;
    if (rule.ruleContent === undefined || rule.ruleContent === null) {
      return { toolName, ruleContent: '', hasParens: false };
    }
    if (typeof rule.ruleContent !== 'string' || hasControlChar(rule.ruleContent)) return null;
    if (rule.ruleContent && !hasBalancedParens(rule.ruleContent)) return null;
    return { toolName, ruleContent: rule.ruleContent, hasParens: rule.ruleContent.length > 0 };
  }
  return null;
}

function globSegmentToRegExp(seg) {
  let out = '^';
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (ch === '*') {
      out += '.*';
    } else if (ch === '?') {
      out += '.';
    } else if (ch === '[') {
      const close = seg.indexOf(']', i + 1);
      if (close === -1) return null;
      let inner = seg.slice(i + 1, close);
      if (inner.startsWith('!')) inner = `^${inner.slice(1)}`;
      out += `[${inner.replace(/\\/g, '\\\\')}]`;
      i = close;
    } else if (ch === '{') {
      const close = seg.indexOf('}', i + 1);
      if (close === -1) return null;
      const body = seg.slice(i + 1, close);
      // 花括号内含任何通配/嵌套元字符时 fail-closed 返回 null（调用方视为命中受保护目标并拒绝）
      if (GLOB_META_RE.test(body)) return null;
      const alts = body.split(',').map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      out += `(?:${alts.join('|')})`;
      i = close;
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  out += '$';
  try {
    return new RegExp(out, 'i');
  } catch {
    return null;
  }
}

/** 单段 glob 是否可能匹配目标字面量（无法安全解析的畸形 glob 保守视为匹配）。 */
function globSegmentMayMatch(seg, literal) {
  if (!seg) return false;
  if (!GLOB_META_RE.test(seg)) return seg.toLowerCase() === literal.toLowerCase();
  const re = globSegmentToRegExp(seg);
  return re ? re.test(literal) : true;
}

function isPureWildcardSeg(seg) {
  return /^\*+$/.test(seg);
}

function extractCommandFirstWord(prefix) {
  const tokens = prefix.trim().split(/\s+/).filter(Boolean);
  let idx = 0;
  while (idx < tokens.length && ENV_ASSIGN_TOKEN_RE.test(tokens[idx])) idx += 1;
  const cmdTokens = tokens.slice(idx);
  if (!cmdTokens.length) return { word: '', cmdTokens: [] };
  const rawFirst = cmdTokens[0].replace(/^['"]+|['"]+$/g, '');
  const base = rawFirst.split(/[/\\]/).pop() || '';
  const word = base.replace(/\.(?:exe|cmd|bat|com|ps1)$/i, '').toLowerCase();
  return { word, cmdTokens };
}

function hasUnsafeSubcommandPrefix(word, cmdTokens) {
  const args = cmdTokens.slice(1).map((t) => t.replace(/^['"]+|['"]+$/g, ''));
  const lowerArgs = args.map((t) => t.toLowerCase());
  const firstSub = lowerArgs[0] || '';
  if (word === 'uv') {
    return lowerArgs.some((a) => a === 'run' || a === 'tool' || a === 'pip' || a === 'x');
  }
  if (word === 'git') {
    for (let i = 0; i < args.length; i += 1) {
      const raw = args[i];
      const low = lowerArgs[i];
      if (/^-[cC](?:$|.)/.test(raw)) return true;
      if (/^--(?:exec-path|git-dir|work-tree|config-env|upload-pack|receive-pack)(?:=|$)/.test(low)) return true;
    }
    const subCmd = lowerArgs.find((a) => !a.startsWith('-')) || '';
    if (['config', 'alias', 'clone', 'submodule', 'bisect', 'rebase', 'filter-branch', 'upload-pack', 'receive-pack'].includes(subCmd)) {
      return true;
    }
    return false;
  }
  if (word === 'npm') {
    if (['exec', 'x', 'install', 'i', 'add', 'ci', 'pkg', 'config', 'run-script', 'init', 'create'].includes(firstSub)) return true;
    if (firstSub === 'run' && lowerArgs.length < 2) return true;
    return false;
  }
  if (word === 'pnpm') {
    if (['dlx', 'exec', 'install', 'i', 'add', 'config', 'init', 'create'].includes(firstSub)) return true;
    if (firstSub === 'run' && lowerArgs.length < 2) return true;
    return false;
  }
  if (word === 'yarn') {
    if (['dlx', 'exec', 'node', 'install', 'add', 'config', 'init', 'create'].includes(firstSub)) return true;
    if (firstSub === 'run' && lowerArgs.length < 2) return true;
    return false;
  }
  if (word === 'pip' || word === 'pip3') return true;
  if (word === 'brew') {
    return ['install', 'reinstall', 'upgrade', 'tap', 'edit', 'ruby', 'sh'].includes(firstSub);
  }
  return false;
}

function pathContainsProtectedClaudeSegment(resolvedPath, { home, pathApi, fsApi, platform }) {
  const realFn = fsApi?.realpathSync || DEFAULT_FS.realpathSync;
  const resolvedReal = realpathNearest(resolvedPath, pathApi, realFn);
  const ci = pathApi.sep === '\\' || platform === 'win32' || platform === 'darwin';
  const fold = (s) => (ci ? String(s).toLowerCase() : String(s));
  const homeTargets = [];
  if (typeof home === 'string' && home) {
    const hAbs = pathApi.resolve(home);
    const hReal = realpathNearest(hAbs, pathApi, realFn);
    homeTargets.push(fold(pathApi.join(hAbs, '.claude.json')), fold(pathApi.join(hReal, '.claude.json')));
  }
  for (const cand of [resolvedPath, resolvedReal]) {
    const segs = String(cand).split(/[/\\]+/).filter(Boolean).map((s) => s.toLowerCase());
    if (segs.includes('.claude') || segs.includes('.claude.json')) return true;
    const bn = pathApi.basename(cand);
    const pn = pathApi.basename(pathApi.dirname(cand)).toLowerCase();
    if (pn === '.claude' && PROTECTED_SETTINGS_BASENAME_RE.test(bn)) return true;
    if (homeTargets.includes(fold(cand))) return true;
  }
  return false;
}

function ruleTargetsProtectedPath(spec, { cwd, home, pathApi, fsApi, platform }) {
  const norm = spec.replace(/\\/g, '/').trim();
  if (!norm) return true;
  const hasAnyGlob = GLOB_META_RE.test(norm);
  const ci = pathApi.sep === '\\' || platform === 'win32' || platform === 'darwin';
  const fold = (s) => (ci ? String(s).toLowerCase() : String(s));

  // 0) 第一性原理一刀切：禁止任何 `.` / `..` 路径段与 Windows 盘符相对路径（如 C:foo/**、C:../**）
  const rawSegs = norm.split('/').filter(Boolean);
  if (rawSegs.includes('.') || rawSegs.includes('..')) return true;
  if (/^\/+[A-Za-z]:[^/]|^[A-Za-z]:[^/]/.test(norm)) return true;

  // 1) 字符串段级通配/字面兜底检查：拦截任意可能触及 .claude/settings*.json 或 .claude.json 的规则
  for (let i = 0; i < rawSegs.length; i += 1) {
    const seg = rawSegs[i];
    const segFold = fold(seg);
    // 命中 .claude 或可匹配 .claude 的非纯星号通配段（如 .claud?、.cl*、.*、[.c]laude、{.claud*,foo}）
    if (!isPureWildcardSeg(seg) && globSegmentMayMatch(seg, '.claude')) {
      const next = rawSegs[i + 1];
      if (!next || GLOB_META_RE.test(next) || PROTECTED_SETTINGS_BASENAME_RE.test(next)) return true;
    }
    // 命中 .claude.json 或可覆盖 .claude.json / settings.json 的非纯星号通配段（如 .claude.js*、*.json、**/*.json）
    if (!isPureWildcardSeg(seg) && globSegmentMayMatch(seg, '.claude.json')) return true;
    // 无目录锚点且仅剩匹配 settings*.json 的通配（如 **/settings*.json、settings*.json、*/{settings*.json,foo}）
    if (i === rawSegs.length - 1 && !isPureWildcardSeg(seg)
      && (globSegmentMayMatch(seg, 'settings.json') || globSegmentMayMatch(seg, 'settings.local.json'))) {
      const prev = rawSegs[i - 1];
      if (!prev || prev === '**' || prev === '*' || globSegmentMayMatch(prev, '.claude')) return true;
    }
    // 显式字面 .claude / .claude.json
    if (segFold === '.claude.json') return true;
  }

  // 去掉末尾递归/单层通配，保留前缀路径以识别盘根/根目录/家目录及逃逸路径
  const withoutGlob = norm.replace(/\/+(?:\*\*|\*|\?)+$/, '');
  const candidateRaw = withoutGlob || norm;

  // 2) 显式识别并规范化 Windows 盘符形态（跨平台生效，封堵 Edit(C:/**)、Edit(//C:/**) 等绕过）
  const winDriveMatch = candidateRaw.match(/^\/+([A-Za-z]:(?:\/.*)?)$/) || candidateRaw.match(/^([A-Za-z]:(?:\/.*)?)$/);
  if (winDriveMatch) {
    const winRaw = winDriveMatch[1].replace(/\//g, '\\');
    const winNormalizedInput = /^[A-Za-z]:$/.test(winRaw) ? `${winRaw}\\` : winRaw;
    const winStaticPart = winNormalizedInput.split(/[*?[\]{}]/)[0].replace(/\\+$/, '') || winNormalizedInput;
    const winCheckInput = /^[A-Za-z]:$/.test(winStaticPart) ? `${winStaticPart}\\` : winStaticPart;
    const winResolved = path.win32.resolve(winCheckInput);
    const winRoot = path.win32.parse(winResolved).root;
    if (winResolved.toLowerCase() === winRoot.toLowerCase()) return true;
    if (pathContainsProtectedClaudeSegment(winResolved, {
      home: typeof home === 'string' && /^[A-Za-z]:[\\/]/.test(home) ? home : null,
      pathApi: path.win32,
      fsApi,
      platform: 'win32',
    })) {
      return true;
    }
    if (hasAnyGlob && (platform === 'win32' || pathApi.sep === '\\')) {
      if (dirAuthRefused(winResolved, home, path.win32, fsApi || DEFAULT_FS, 'win32')) return true;
    }
    if (typeof home === 'string' && /^[A-Za-z]:[\\/]/.test(home)) {
      if (dirAuthRefused(winResolved, home, path.win32, fsApi || DEFAULT_FS, 'win32')) return true;
    }
    return false;
  }

  // 3) POSIX / 相对路径检查：Claude 路径规则以 `//abs/path` 表达文件系统绝对路径（对应单 `/` 绝对路径）
  let fsPath = candidateRaw;
  if (fsPath.startsWith('//')) fsPath = fsPath.slice(1);
  if (/^~(?:$|\/)/.test(fsPath)) {
    if (!home) return true;
    fsPath = fsPath === '~' ? home : pathApi.join(home, fsPath.slice(2));
  }

  const base = typeof cwd === 'string' && pathApi.isAbsolute(cwd) ? cwd : null;
  const hasGlobInPrefix = GLOB_META_RE.test(fsPath);

  if (hasGlobInPrefix) {
    // 取第一个含通配符段之前的静态目录锚点；无有效静态锚点或相对路径缺 cwd 时 fail-closed 拒绝
    const fsSegs = fsPath.split('/');
    const staticSegs = [];
    for (const s of fsSegs) {
      if (GLOB_META_RE.test(s)) break;
      staticSegs.push(s);
    }
    const staticAnchor = staticSegs.join('/');
    if (!staticAnchor || staticAnchor === '/') return true;
    if (!pathApi.isAbsolute(staticAnchor) && !base) return true;
    const anchorResolved = pathApi.isAbsolute(staticAnchor)
      ? pathApi.resolve(staticAnchor)
      : pathApi.resolve(base, staticAnchor);
    const realFn = fsApi?.realpathSync || DEFAULT_FS.realpathSync;
    const anchorReal = realpathNearest(anchorResolved, pathApi, realFn);
    if (pathContainsProtectedClaudeSegment(anchorResolved, { home, pathApi, fsApi, platform })) return true;
    if (dirAuthRefused(anchorResolved, home, pathApi, fsApi || DEFAULT_FS, platform)
      || dirAuthRefused(anchorReal, home, pathApi, fsApi || DEFAULT_FS, platform)) {
      return true;
    }
    if (!pathApi.isAbsolute(staticAnchor) && base
      && !isPathInsideDirs(anchorResolved, [base], { cwd: base, pathApi, fsApi: fsApi || DEFAULT_FS, platform })) {
      return true;
    }
    return false;
  }

  // 非绝对路径：含通配符且缺 cwd 时 fail-closed 拒绝
  const isAbsFsPath = pathApi.isAbsolute(fsPath);
  if (!isAbsFsPath && !base) {
    if (hasAnyGlob) return true;
    return false;
  }

  const resolvedInput = isAbsFsPath
    ? pathApi.resolve(fsPath)
    : pathApi.resolve(base, fsPath);
  const realFn = fsApi?.realpathSync || DEFAULT_FS.realpathSync;
  const resolvedReal = realpathNearest(resolvedInput, pathApi, realFn);

  // 相对路径不得逃逸出 cwd 工作区
  if (!isAbsFsPath && base
    && !isPathInsideDirs(resolvedInput, [base], { cwd: base, pathApi, fsApi: fsApi || DEFAULT_FS, platform })) {
    return true;
  }

  if (pathContainsProtectedClaudeSegment(resolvedInput, { home, pathApi, fsApi, platform })) return true;
  // 含通配（如 Edit(//Users/**) 或 Edit(//home/alice/**)）且锚定根目录、家目录或其上级 → 拒绝
  if (hasAnyGlob && (dirAuthRefused(resolvedInput, home, pathApi, fsApi || DEFAULT_FS, platform)
    || dirAuthRefused(resolvedReal, home, pathApi, fsApi || DEFAULT_FS, platform))) {
    return true;
  }
  return false;
}

/**
 * 永久权限规则安全底线校验（前后端规则构造、守卫与 settings.json 写盘全链路共用）：
 * - 拒绝控制字符（含 \r/\n）、不配对括号、空规则体 `Tool()` / `Tool(   )`
 * - 拒绝宽泛规则（Bash(*)/Bash(:*)/Edit(*)/Edit(**)/Edit(/**)/Write(*)/裸命令或裸文件工具等）
 * - 拒绝 runner/shell/版本化解释器及高危子命令或裸词头 `:*` 前缀通配规则（如 Bash(env:*)/Bash(python3.11:*)/Bash(uv run:*)/Bash(git -c:*)）
 * - 拒绝 `.` / `..` 路径段、Windows 盘符相对路径、花括号内通配以及指向受保护配置/盘根/家目录的规则
 */
export function isSafeAlwaysAllowRule(rule, { cwd = null, home = homedir(), pathApi = path, fsApi = DEFAULT_FS, platform = process.platform } = {}) {
  const parsed = parsePermissionRuleSpec(rule);
  if (!parsed) return false;
  const { toolName, ruleContent, hasParens } = parsed;
  const spec = ruleContent.trim();
  if (hasParens && !spec) return false;
  if (!spec) return !CONTENT_REQUIRED_TOOLS.has(toolName);

  if (COMMAND_RULE_TOOLS.has(toolName)) {
    if (/^[*\s:?]+$/.test(spec)) return false;
    if (/^[*?:]/.test(spec)) return false;
    const isPrefixRule = spec.endsWith(':*');
    const prefix = isPrefixRule ? spec.slice(0, -2).trim() : spec;
    if (!prefix || /[*?]/.test(prefix)) return false;
    if (!/[A-Za-z0-9_/\\.-]/.test(prefix)) return false;
    if (isPrefixRule) {
      if (SHELL_PREFIX_META_RE.test(prefix)) return false;
      if (/^!(?:$|\s|.)/.test(prefix)) return false;
      const { word, cmdTokens } = extractCommandFirstWord(prefix);
      if (!word) return false;
      if (SHELL_RESERVED_FIRST_WORDS.has(word)) return false;
      if (RUNNER_OR_SHELL_PREFIX_WORDS.has(word) || VERSIONED_INTERPRETER_RE.test(word)) return false;
      if (cmdTokens.length === 1 && UNSAFE_BARE_PREFIX_WORDS.has(word)) return false;
      if (hasUnsafeSubcommandPrefix(word, cmdTokens)) return false;
    }
    if (isDangerousCommand(toolName, { command: prefix }) || isNarrowConfirmCommand(toolName, { command: prefix })) {
      return false;
    }
    return true;
  }

  if (toolName === 'WebFetch') {
    if (!spec.startsWith('domain:')) return false;
    const host = spec.slice('domain:'.length).trim();
    if (!host || /[*?\s/]/.test(host)) return false;
    return true;
  }

  if (FILE_RULE_TOOLS.has(toolName)) {
    const norm = spec.replace(/\\/g, '/');
    const stripped = norm.replace(/^\/+/, '');
    if (!stripped) return false;
    if (/^[*/?.~\s]+$/.test(stripped)) return false;
    if (/^(?:\.{1,2}|~)(?:\/+(?:\*+|\?+))*\/?$/.test(stripped)) return false;
    if (ruleTargetsProtectedPath(norm, { cwd, home, pathApi, fsApi, platform })) return false;
    return true;
  }

  // 其余工具（如 MCP）若带规则内容，禁止纯通配符
  if (/^[*\s:?]+$/.test(spec)) return false;
  return true;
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
    let raw = null;
    if (input && typeof input === 'object') {
      if (typeof input.file_path === 'string' && input.file_path.length > 0) raw = input.file_path;
      else if (typeof input.notebook_path === 'string' && input.notebook_path.length > 0) raw = input.notebook_path;
    }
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
