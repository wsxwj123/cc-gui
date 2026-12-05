// r225:权限判定的共用纯函数。前后端共用,必须保持零 node 依赖(前端经 vite 直接引用,先例 cli-strings.js)。
// 用处:chat.js 的执行前检查(PreToolUse 回调)、canUseTool 的强制确认判定、切档重裁;前端的危险命令卡与「始终允许」隐藏。

// 危险命令清单拆成两段(合起来与改动前 chat.js / useWebSocket.js 两份正则逐项相同)。
// 文件破坏项:「接受编辑」档由执行前检查强制确认(原生 acceptEdits 会直接执行其中的 rm -r / -f 等写法)。
// format <盘符>: 原清单里有、方案两段都没点名,按「破坏数据」归这一段(偏严)。
export const FILE_DESTROY_BASH = /\brm\s+-[a-z]*[rf]|\brm\s+--(recursive|force)|\bgit\s+clean\s+-[a-z]*f|\bfind\b[^\n]*-delete\b|\bshred\b|\btruncate\b|\bmkfs\b|\bdd\s+if=[^\n]*of=\/dev|>\s*\/dev\/sd|\b(del|erase)\b[^\n]*\/[sq]|\brd\b[^\n]*\/s|\brmdir\b[^\n]*\/s|\bremove-item\b[^\n]*-(recurse|force)|\bformat\s+[a-z]:/i;
// 其余项:安装依赖、git 推送 / 重置 / 删分支、sudo、管道到 sh、drop table。原生 acceptEdits 对它们询问(9.10 第 5 条实测),
// 执行前检查不加规则(用户常给它们写允许规则,钩子 ask 会越过这些规则);只在弹卡时强制确认。
export const OTHER_DANGEROUS_BASH = /\bgit\s+push\b[^\n]*(--force|\s-f\b)|\bgit\s+reset\s+--hard\b|\bgit\s+branch\s+-D\b|\bdrop\s+(table|database)\b|[|]\s*(sudo\s+)?(ba)?sh\b|\bnpm\s+(i|install|add)\b|\bpnpm\s+(i|install|add)\b|\byarn\s+(add|install)\b|\bpip[23]?\s+install\b|\bbrew\s+install\b|\bsudo\b/i;
export const DANGEROUS_BASH = new RegExp(`${FILE_DESTROY_BASH.source}|${OTHER_DANGEROUS_BASH.source}`, 'i');

// 删除闭集(方案 9.1,正则以 .devflow/r225-spike/delete-cmd-table-v2.mjs 为准):原生 acceptEdits 直接执行的删除写法只有 rm、rmdir 一族,
// 其余删除写法原生都询问(N1 实测)。只认命令位置:行首与 ; & | ( { $( 反引号 换行,以及 then / do / else / ! 之后,可带前缀与路径前缀;
// 空白之后不算命令位置(echo rm、git rm 不命中)。
// 前缀(9.10 第 20a 条):命令行 2.1.334「接受编辑」档放行判定(SA())先剥掉 timeout <时长>、time、nice、stdbuf、nohup、command、builtin、
// noglob 与变量赋值,再看首词是不是 rm / rmdir;这里全部照剥,另加命令行不剥的 env、sudo、exec 与 --(并进闭集偏严)。前缀的选项写法
// 认不全的(合并短选项、缩写长选项等)这条正则不命中,由下面的命令词检查(RUNNER_OPTS)按「认不准」询问。
const DELETE_PREFIX_WORDS = [
  '[A-Za-z_][A-Za-z0-9_]*=\\S*', 'env', 'sudo(?:\\s+-\\S+)*', 'exec', 'nohup', 'noglob', 'builtin', '--',
  'command(?:\\s+-p+)*',
  'time(?:\\s+-p)?',
  'timeout(?:\\s+(?:--(?:foreground|preserve-status|verbose)|--(?:kill-after|signal)(?:=|\\s+)\\S+|-v|-[ks]\\s*\\S+))*(?:\\s+--)?\\s+\\d+(?:\\.\\d+)?[smhd]?',
  'nice(?:\\s+(?:-n\\s*-?\\d+|-[-+]?\\d+|--adjustment(?:=|\\s+)-?\\d+))?',
  'stdbuf(?:\\s+(?:-[ioe]\\s*\\S+|--(?:input|output|error)(?:=|\\s+)\\S+))*',
];
export const NATIVE_AUTO_DELETE = new RegExp(
  `(?:^|[;&|({\`\\n]|\\$\\(|\\b(?:then|do|else)\\s|!\\s)\\s*(?:(?:${DELETE_PREFIX_WORDS.join('|')})\\s+)*\\\\?(?:\\/\\S*\\/)?(?:rm|rmdir)(?=\\s|$|[;&|)\`])`,
  'i',
);
// PowerShell 工具(仅 Windows;输入字段没取到样本):命令里出现删除类 cmdlet 或别名即算。
export const PS_DELETE = /(?:^|[^\w-])(?:remove-item|ri|rm|rmdir|del|erase|rd)(?![\w-])/i;
// PowerShell 认不准(9.10 第 20b 条,仅 Windows;Windows 上未实测,发版前兼容审查实测):命令行在「接受编辑」档按语法树取规范化后的命令名
// 判放行,反引号转义(r`m、Re`move-Item)、& 调用运算符(& 'rm' a、& $cmd)、. 点调用(. rm a、.("rm") a)都能让命令名与原文不同,
// 上面按原文认删除动词的正则认不出 → 含这些写法一律询问。& 不算调用运算符的写法:&&(连写)与 >&(2>&1 这类重定向);. 只认语句开头、
// 后面跟空白、引号、$、括号、花括号、& 或 @ 的(.\x.ps1、./x、..\x 是路径,不算)。不用后行断言:前端也解析这个模块,老 WebKit 不支持。
// 第 20b 条追加:点调用前面认的位置补上 = , \r } ) || 与 return / throw(大小写不限),. 后面跟的字符一并认 Unicode 引号。
// PowerShell 把 ‘ ’ ‚ ‛ 当单引号、“ ” „ 当双引号(用字符码写,不在源码里放这几个字符)。
const PS_SINGLE_QUOTES = "'" + String.fromCharCode(0x2018, 0x2019, 0x201a, 0x201b);
const PS_DOUBLE_QUOTES = '"' + String.fromCharCode(0x201c, 0x201d, 0x201e);
export const PS_UNCLEAR = new RegExp(
  `\`|(?:^|[^&>])&(?!&)|(?:^|[;|\\n\\r{}()=,]|&&|\\breturn\\s|\\bthrow\\s)\\s*\\.(?=[\\s$({&@${PS_SINGLE_QUOTES}${PS_DOUBLE_QUOTES}])`,
  'i',
);
const PS_WORD_CHAR = /[A-Za-z0-9_-]/;
// 第 20b 条再追加:PowerShell 改白名单(按位置列举的写法总会漏)。「接受编辑」档只有同时满足四条才不表态,否则按认不准询问
// (Windows 上未实测,发版前兼容审查实测):① 整条命令不含控制字符、; | & ( ) { } [ ] < > @ $ # % 反引号、Unicode 引号与
// Unicode 破折号(制表符属控制字符,也询问);② 按空格切词(引号整词不切开),每个词要么全是普通字符(任何文字的字母和数字,及 _ - . : \ / , = * ? ~ +),
// 要么首尾是同一种 ASCII 引号、中间只有普通字符和空格(收尾引号后面只能是空白或结尾);③ 第一个词不是 .;
// ④ 去掉引号后的文本不命中删除动词(PS_DELETE,带模块名也算)。代价:管道、重定向、变量、多条语句、-Path:'x' 这类写法比原生多问。
const PS_FORBIDDEN = new RegExp(`[\\p{Cc};|&(){}\\[\\]<>@$#%\`${PS_SINGLE_QUOTES.slice(1)}${PS_DOUBLE_QUOTES.slice(1)}]|(?!-)\\p{Pd}`, 'u');
const PS_PLAIN_WORD = /^[\p{L}\p{N}_\-.:\\\/,=*?~+]+$/u;
const PS_QUOTED_BODY = /^[\p{L}\p{N}_\-.:\\\/,=*?~+ ]*$/u;
function psCommandWhitelisted(cmd) {
  if (PS_FORBIDDEN.test(cmd)) return false;
  const words = [];
  for (let i = 0; i < cmd.length;) {
    const c = cmd[i];
    if (c === ' ') { i += 1; continue; }
    if (c === "'" || c === '"') {
      const j = cmd.indexOf(c, i + 1);
      if (j < 0 || (j + 1 < cmd.length && cmd[j + 1] !== ' ')) return false;
      const body = cmd.slice(i + 1, j);
      if (!PS_QUOTED_BODY.test(body)) return false;
      words.push(body); i = j + 1; continue;
    }
    let j = i;
    while (j < cmd.length && cmd[j] !== ' ') j += 1;
    const w = cmd.slice(i, j);
    if (!PS_PLAIN_WORD.test(w)) return false;
    words.push(w); i = j;
  }
  if (words[0] === '.') return false;
  return !PS_DELETE.test(words.join(' '));
}
/**
 * PowerShell 命令认不准(「接受编辑」档询问):PS_UNCLEAR 与白名单(psCommandWhitelisted,第 20b 条再追加)之外,
 * 逐字扫描保留作第二道(第 20b 条追加,Windows 上未实测):
 * 引号(含 Unicode 引号)紧跟在字母、数字、连字符或下划线后面(Re'move-Item'、R"emove-Item" 会被解析成 Remove-Item);
 * 引号外的 $ 紧跟在这些字符后面;双引号串里的 $( 子表达式(会执行命令);@' @" here-string;引号不配对。
 * 以引号开头的参数('a b.txt'、"x y.txt")不因引号本身被拦。
 */
export function psCommandUnclear(cmd) {
  if (typeof cmd !== 'string' || PS_UNCLEAR.test(cmd)) return true;
  if (!psCommandWhitelisted(cmd)) return true;
  let quote = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const c = cmd[i];
    const next = cmd[i + 1];
    if (quote) {
      const closers = quote === 's' ? PS_SINGLE_QUOTES : PS_DOUBLE_QUOTES;
      if (quote === 'd' && c === '$' && next === '(') return true;
      if (closers.includes(c)) { if (next !== undefined && closers.includes(next)) i += 1; else quote = null; }
      continue;
    }
    const prevWord = i > 0 && PS_WORD_CHAR.test(cmd[i - 1]);
    const single = PS_SINGLE_QUOTES.includes(c);
    if (single || PS_DOUBLE_QUOTES.includes(c)) {
      if (prevWord || (i > 0 && cmd[i - 1] === '@')) return true;
      quote = single ? 's' : 'd';
      continue;
    }
    if (c === '$' && prevWord) return true;
  }
  return quote !== null;
}

// 命令超过 64 KB 不做正则判断,一律按需要确认处理(正则代价有界,也防超长命令把要害藏在后面)。
export const CONFIRM_COMMAND_MAX_BYTES = 64 * 1024;
function overLimit(s) {
  if (s.length > CONFIRM_COMMAND_MAX_BYTES) return true;
  if (s.length * 3 <= CONFIRM_COMMAND_MAX_BYTES) return false; // UTF-8 每个 UTF-16 单元至多 3 字节
  return new TextEncoder().encode(s).length > CONFIRM_COMMAND_MAX_BYTES;
}
const COMMAND_TOOLS = new Set(['Bash', 'PowerShell']);

/**
 * 弹卡时是否强制确认:删除闭集、整份危险命令清单、超长或形态未知(command 不是字符串)的命令。
 * 只认 Bash 与 PowerShell 两个工具,其余工具一律 false。
 */
export function isConfirmCommand(toolName, input) {
  if (!COMMAND_TOOLS.has(toolName)) return false;
  const cmd = input?.command;
  if (typeof cmd !== 'string' || overLimit(cmd)) return true;
  if (DANGEROUS_BASH.test(cmd)) return true;
  return toolName === 'Bash' ? (NATIVE_AUTO_DELETE.test(cmd) || bashCommandUnclear(cmd)) : (PS_DELETE.test(cmd) || psCommandUnclear(cmd));
}

/**
 * 「接受编辑」档执行前检查要拦下来问人的命令(钩子返回 ask):删除闭集与文件破坏项、PowerShell 删除动词与认不准的写法(PS_UNCLEAR)、
 * 超长或形态未知的命令。
 * 危险命令清单的其余项不在这里(原生会询问,见上面 OTHER_DANGEROUS_BASH 的注释)。
 * Bash(9.10 第 26 条):先剔除 heredoc 正文(stripHeredocBodies,只用于判定,交给命令行的命令不变),删除判定与认不准判定都看剔除后的文本;
 * 剔除不了(认不准)直接询问。
 */
export function isHookConfirmCommand(toolName, input) {
  if (!COMMAND_TOOLS.has(toolName)) return false;
  const cmd = input?.command;
  if (typeof cmd !== 'string' || overLimit(cmd)) return true;
  if (toolName !== 'Bash') return FILE_DESTROY_BASH.test(cmd) || PS_DELETE.test(cmd) || psCommandUnclear(cmd);
  let text;
  try { text = stripHeredocBodies(cmd); } catch { return true; }
  return text === null || FILE_DESTROY_BASH.test(text) || NATIVE_AUTO_DELETE.test(text) || bashCommandUnclear(text);
}

// 档位宽窄(方案 9.1):规划 = 逐步确认 = 不打扰 < 接受编辑 < 自动 < 放任。认不出的档位返回 null。
const MODE_BREADTH = { plan: 0, default: 0, dontAsk: 0, acceptEdits: 1, auto: 2, bypassPermissions: 3 };
export function modeBreadth(mode) {
  return typeof mode === 'string' && Object.prototype.hasOwnProperty.call(MODE_BREADTH, mode) ? MODE_BREADTH[mode] : null;
}
/**
 * 提权守卫的判据:命令行报告的档位(钩子输入 permission_mode)是否比界面档位宽。
 * 没报档(旧命令行不带该字段)不判;报了认不出的档位按更宽处理(偏严:宁可多问一次);界面档位认不出时按最窄比较。
 */
export function isCliModeWider(cliMode, guiMode) {
  if (typeof cliMode !== 'string' || !cliMode) return false;
  const cli = modeBreadth(cliMode);
  const gui = modeBreadth(guiMode) ?? 0;
  return cli === null ? true : cli > gui;
}

export const NATIVE_GUI_MODES = new Set(['acceptEdits', 'dontAsk', 'bypassPermissions']);
export const HOOK_REASON_CONFIRM_DELETE = '「接受编辑」档:删除或破坏文件的命令需要确认';
export const HOOK_REASON_MCP_AUTO = '已勾选自动执行的 MCP 服务器';
export const HOOK_REASON_SLOT_ALLOW = '本会话挂接的免确认工具';

/**
 * 执行前检查的规则阶段(原生三档,方案 9.1 第 4 步)。纯函数:读文件、读槽状态的结果由调用方传进来。
 *   mode:界面档位;mcpAutoApproved:该工具属于勾了「自动执行」的 MCP 服务器;preAllowed:槽级免确认工具(条件同 canUseTool)。
 * 返回 { decision: 'ask', forcedConfirm: true, reason } | { decision: 'allow', reason } | null(不表态,交给命令行)。
 * 提问工具一律不表态:「不打扰」档由原生拒绝,另两档原生照常调 canUseTool 弹提问卡(9.10 第 2 条)。
 */
export function nativeModeHookDecision({ mode, toolName, toolInput, mcpAutoApproved = false, preAllowed = false } = {}) {
  if (toolName === 'AskUserQuestion') return null;
  if (mode === 'acceptEdits') {
    if (isHookConfirmCommand(toolName, toolInput)) return { decision: 'ask', forcedConfirm: true, reason: HOOK_REASON_CONFIRM_DELETE };
    if (mcpAutoApproved === true) return { decision: 'allow', reason: HOOK_REASON_MCP_AUTO };
    return null;
  }
  if (mode === 'dontAsk') {
    if (mcpAutoApproved === true) return { decision: 'allow', reason: HOOK_REASON_MCP_AUTO };
    if (preAllowed === true) return { decision: 'allow', reason: HOOK_REASON_SLOT_ALLOW };
    return null;
  }
  return null;
}


// ── r225 安全修复:命令位置上的词「认不准就问」 ─────────────────────────────────────────────
// 删除闭集按字面认 rm / rmdir;命令行自己会把 "rm"、r''m、\rm、$'rm' 这类写法还原成 rm,在「接受编辑」档直接执行。所以每一段简单命令
// (管道、&&、||、;、&、换行、子 shell、命令替换、进程替换分开)剥掉变量赋值、then / do / if 等关键字与 env / command / sudo / exec /
// nohup / time / timeout / nice / stdbuf / noglob / builtin 前缀之后的命令词,只要含引号、反斜杠、$、反引号、通配符或花括号,一律按需要确认处理。bash -c / sh -c / eval 的参数能
// 去引号还原就按同样规则查,还原不了就询问;从标准输入读脚本的 shell(heredoc、管道、here-string)询问。整条命令认不出(引号或括号
// 不配对、不加引号的 heredoc 正文里有命令替换、heredoc 结束词写法认不出、找不到结束行)同样询问。heredoc 正文先剔除再查(第 26 条,
// 见 stripHeredocBodies)。
const UNSAFE_WORD_CHARS = /["'\\$`*?[{]/;
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const KEYWORD_PREFIXES = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{']);
// 前缀命令的选项:flags 不带参数,withArg 跳过下一个词,attached 是参数连写的选项(-k5、--signal=TERM),describe 只查不执行;
// operand 是选项之后必有的一个参数(timeout 的时长);其余选项、写法认不出的时长都按认不准。sudo 带任何选项都认不出。
// 覆盖命令行「接受编辑」档放行判定剥的全部前缀(9.10 第 20a 条:timeout、nice、stdbuf、noglob、builtin、command、nohup、time),
// 另加 env、sudo、exec。
const RUNNER_OPTS = {
  env: { flags: new Set(['-i', '-0', '-v', '-', '--ignore-environment', '--null', '--debug']), withArg: new Set(['-u', '-C', '-P', '--unset', '--chdir']) },
  command: { flags: new Set(['-p']), withArg: new Set(), describe: new Set(['-v', '-V']) },
  exec: { flags: new Set(['-c', '-l', '-cl', '-lc']), withArg: new Set(['-a']) },
  time: { flags: new Set(['-p']), withArg: new Set() },
  nohup: { flags: new Set(), withArg: new Set() },
  sudo: { flags: new Set(), withArg: new Set() },
  noglob: { flags: new Set(), withArg: new Set() },
  builtin: { flags: new Set(), withArg: new Set() },
  timeout: {
    flags: new Set(['-v', '--verbose', '--foreground', '--preserve-status']),
    withArg: new Set(['-k', '-s', '--kill-after', '--signal']),
    attached: /^(?:-[ks].|--(?:kill-after|signal)=)/,
    operand: /^\d+(?:\.\d+)?[smhd]?$/,
  },
  nice: { flags: new Set(), withArg: new Set(['-n', '--adjustment']), attached: /^(?:-[-+]?\d+$|-n.|--adjustment=)/ },
  stdbuf: { flags: new Set(), withArg: new Set(['-i', '-o', '-e', '--input', '--output', '--error']), attached: /^(?:-[ioe].|--(?:input|output|error)=)/ },
};
const INLINE_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const SHELL_OPTS_WITH_ARG = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
const MAX_INLINE_DEPTH = 3;

// heredoc 正文:从 i(<< 所在行的下一行行首)跳到结束行之后;结束行是第一行恰好等于结束词的行(<<- 先去掉行首制表符再比)。
// 找不到结束行返回 -1(9.10 第 26 条)。不加引号的结束词,正文里的 $(、反引号、${、$[ 会展开执行,行尾反斜杠是续行(两行拼起来
// 才和结束词比,bash 3.2 与 zsh 5.9 实测)→ 认不出,返回 -1。
const UNQUOTED_HEREDOC_UNCLEAR = /\$\(|`|\$\{|\$\[|\\$/;
function skipHeredoc(cmd, i, { delim, quoted, dash }) {
  while (i < cmd.length) {
    let j = cmd.indexOf('\n', i);
    if (j < 0) j = cmd.length;
    const line = cmd.slice(i, j);
    if ((dash ? line.replace(/^\t+/, '') : line) === delim) return Math.min(j + 1, cmd.length);
    if (!quoted && UNQUOTED_HEREDOC_UNCLEAR.test(line)) return -1;
    i = j + 1;
  }
  return -1;
}
// 读 heredoc 的结束词(i 指向 << 之后)。返回 { delim, quoted, dash, next };写法认不出(半引半不引、带 $ 或反引号)返回 null。
// 词只在空格、制表符、换行与 ; & | ( ) < > 处断开(\r 等其余字符 shell 算在词里);以反斜杠结尾的词(续行或转义空白,结束词会接上
// 后面的字符)认不出。
const HEREDOC_WORD_END = /[ \t\n;&|()<>]/;
function readHeredocDelimiter(cmd, i) {
  let dash = false;
  if (cmd[i] === '-') { dash = true; i += 1; }
  while (cmd[i] === ' ' || cmd[i] === '\t') i += 1;
  const q = cmd[i];
  if (q === "'" || q === '"') {
    const j = cmd.indexOf(q, i + 1);
    if (j < 0) return null;
    const delim = cmd.slice(i + 1, j);
    if (!delim || /["'$`\\]/.test(delim) || (j + 1 < cmd.length && !HEREDOC_WORD_END.test(cmd[j + 1]))) return null;
    return { delim, quoted: true, dash, next: j + 1 };
  }
  let j = i;
  while (j < cmd.length && !HEREDOC_WORD_END.test(cmd[j])) j += 1;
  const word = cmd.slice(i, j);
  if (!word || /["'$`]/.test(word) || word.endsWith('\\')) return null;
  return { delim: word.replace(/\\/g, ''), quoted: word.includes('\\'), dash, next: j };
}
// 从 start 起找与已打开的 ( 配对的 ),跳过引号、转义与反引号;找不到返回 -1。只数括号,不递归。
// 区间里出现 heredoc(<<,不含 <<< here-string)返回 -1:正文里的 ) 会让这里提前收尾、与 bash 的解析错位(9.10 第 20d 条)。
function closeParen(cmd, start) {
  let depth = 1;
  for (let i = start; i < cmd.length; i += 1) {
    const c = cmd[i];
    if (c === '\\') { i += 1; continue; }
    if (c === '<' && cmd[i + 1] === '<') { if (cmd[i + 2] !== '<') return -1; i += 2; continue; }
    if (c === "'") { const j = cmd.indexOf("'", i + 1); if (j < 0) return -1; i = j; continue; }
    if (c === '"' || c === '`') {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== c) j += cmd[j] === '\\' ? 2 : 1;
      if (j >= cmd.length) return -1;
      i = j; continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}
// 从 start 起找结束符 end(反引号或 $'…' 的单引号),跳过转义;找不到返回 -1。
function closeQuoted(cmd, start, end) {
  for (let i = start; i < cmd.length; i += 1) {
    if (cmd[i] === '\\') { i += 1; continue; }
    if (cmd[i] === end) return i;
  }
  return -1;
}
// 9.10 第 26 条:判定前先剔除 heredoc 正文(只用于判定,交给命令行的命令不变)。正文从 << 所在命令行之后的下一行起,到结束行为止
// (见 skipHeredoc),连同结束行一起去掉;<< 与结束词换成 here-string 占位 <<<_,后面的检查按普通重定向处理。结束词带引号或反斜杠的
// 正文按字面去掉;不带的,正文能展开执行时认不准,否则同样去掉(正文里只剩变量展开,不会执行命令)。
// 返回剔除后的文本;没有 heredoc 时原样返回;认不准返回 null:结束词写法认不出、找不到结束行、正文开始前的换行落在引号或里层括号里、
// 括号层收尾时还有没读正文的 heredoc,以及本扫描可能与 shell 切分不一致的写法(case 分支的 )、紧跟 ) 的 #、反引号替换、${…} 里的
// 引号、多出来的 ))与 heredoc 同时出现。
// 已知局限:/bin/bash 3.2 解析 $(…) 时不认 heredoc,正文里不配对的 ) 会提前结束命令替换(实测),这里按 bash 5 / zsh 的解析剔除。
const HEREDOC_PLACEHOLDER = '<<<_';
const CASE_WORD = /^case(?:[ \t\n;&|()<>]|$)/;
function stripHeredocBodies(cmd) {
  if (!cmd.includes('<<')) return cmd;
  const n = cmd.length;
  const stack = [{ kind: 'cmd', pending: [] }]; // cmd:顶层与括号层(换行是命令分隔);dq:双引号串;brace:${…}
  let out = ''; let from = 0; let pendingTotal = 0; let heredocs = 0; let odd = false; let wordStart = true;
  const unterminated = () => (heredocs ? null : cmd);
  for (let i = 0; i < n;) {
    const ctx = stack[stack.length - 1];
    const c = cmd[i];
    if (c === '\\') { if (cmd[i + 1] !== '\n') wordStart = false; i += 2; continue; } // 反斜杠换行是续行,词首状态不变
    if (ctx.kind !== 'cmd') {
      if (c === '\n' && pendingTotal) return null;
      if (c === (ctx.kind === 'dq' ? '"' : '}')) { stack.pop(); i += 1; continue; }
      if (c === '$' && cmd[i + 1] === '(') { stack.push({ kind: 'cmd', pending: [] }); wordStart = true; i += 2; continue; }
      if (c === '$' && cmd[i + 1] === '{') { stack.push({ kind: 'brace' }); i += 2; continue; }
      if (c === '`') { odd = true; const j = closeQuoted(cmd, i + 1, '`'); if (j < 0) return unterminated(); i = j + 1; continue; }
      if (ctx.kind === 'brace' && (c === '"' || c === "'")) odd = true;
      i += 1; continue;
    }
    if (c === "'" || (c === '$' && cmd[i + 1] === "'")) {
      const j = c === "'" ? cmd.indexOf("'", i + 1) : closeQuoted(cmd, i + 2, "'");
      if (j < 0) return unterminated();
      if (pendingTotal && cmd.slice(i, j).includes('\n')) return null;
      wordStart = false; i = j + 1; continue;
    }
    if (c === '"') { stack.push({ kind: 'dq' }); wordStart = false; i += 1; continue; }
    if (c === '`') { odd = true; const j = closeQuoted(cmd, i + 1, '`'); if (j < 0) return unterminated(); wordStart = false; i = j + 1; continue; }
    if (c === '$' && cmd[i + 1] === '{') { stack.push({ kind: 'brace' }); wordStart = false; i += 2; continue; }
    if (c === '(' || ((c === '$' || c === '<' || c === '>') && cmd[i + 1] === '(')) {
      stack.push({ kind: 'cmd', pending: [] }); wordStart = true; i += c === '(' ? 1 : 2; continue;
    }
    if (c === ')') {
      if (stack.length === 1) odd = true;
      else if (ctx.pending.length) return null;
      else stack.pop();
      wordStart = true; i += 1; continue;
    }
    if (c === '\n') {
      if (pendingTotal > ctx.pending.length) return null;
      i += 1;
      if (ctx.pending.length) {
        out += cmd.slice(from, i);
        for (const hd of ctx.pending) { i = skipHeredoc(cmd, i, hd); if (i < 0) return null; }
        from = i; pendingTotal -= ctx.pending.length; ctx.pending = [];
      }
      wordStart = true; continue;
    }
    if (c === '<' && cmd[i + 1] === '<') {
      if (cmd[i + 2] === '<') { wordStart = true; i += 3; continue; } // here-string,不是 heredoc
      const hd = readHeredocDelimiter(cmd, i + 2);
      if (!hd) return null;
      out += cmd.slice(from, i) + HEREDOC_PLACEHOLDER; from = hd.next;
      ctx.pending.push(hd); pendingTotal += 1; heredocs += 1;
      wordStart = false; i = hd.next; continue;
    }
    if (wordStart && c === '#') { // 注释到行尾(换行留给下一轮当命令分隔)
      if (cmd[i - 1] === ')') odd = true;
      const k = cmd.indexOf('\n', i); i = k < 0 ? n : k; continue;
    }
    if (wordStart && CASE_WORD.test(cmd.slice(i, i + 5))) odd = true;
    wordStart = c === ' ' || c === '\t' || c === ';' || c === '&' || c === '|' || c === '<' || c === '>';
    i += 1;
  }
  if (!heredocs) return cmd;
  if (odd || pendingTotal || stack.length > 1) return null;
  return out + cmd.slice(from);
}
// i 处若开始命令替换($(…)、$((…))、反引号),里面的命令按同样规则查。返回替换结束位置;要确认或不配对返回 -1;不是替换返回 null。
function substitutionEnd(cmd, i, depth) {
  if (cmd[i] === '$' && cmd[i + 1] === '(') {
    const j = closeParen(cmd, i + 2);
    if (j < 0) return -1;
    const inner = cmd.slice(i + 2, j);
    if (cmd[i + 2] === '(') return /\$\(|`/.test(inner) ? -1 : j; // 算术展开:里面没有命令替换就放过
    return depth >= MAX_INLINE_DEPTH || commandUnclear(inner, depth + 1) ? -1 : j;
  }
  if (cmd[i] === '`') {
    const j = closeQuoted(cmd, i + 1, '`');
    if (j < 0) return -1;
    return depth >= MAX_INLINE_DEPTH || commandUnclear(cmd.slice(i + 1, j).replace(/\\([`\\$])/g, '$1'), depth + 1) ? -1 : j;
  }
  return null;
}
// 双引号串(start 在开引号之后):返回闭引号位置;不配对或里面的命令替换要确认返回 -1。
function scanDouble(cmd, start, depth) {
  for (let i = start; i < cmd.length; i += 1) {
    if (cmd[i] === '\\') { i += 1; continue; }
    if (cmd[i] === '"') return i;
    const j = substitutionEnd(cmd, i, depth);
    if (j === -1) return -1;
    if (j !== null) i = j;
  }
  return -1;
}
// 去引号还原一个词(给 eval、bash -c 的参数用);含展开($、反引号)或引号不配对返回 null。
function unquoteWord(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i];
    if (c === '$' || c === '`') return null;
    if (c === '\\') { out += raw[i + 1] ?? ''; i += 1; continue; }
    if (c === "'") { const j = raw.indexOf("'", i + 1); if (j < 0) return null; out += raw.slice(i + 1, j); i = j; continue; }
    if (c !== '"') { out += c; continue; }
    let j = i + 1;
    for (; j < raw.length && raw[j] !== '"'; j += 1) {
      if (raw[j] === '$' || raw[j] === '`') return null;
      if (raw[j] === '\\' && '"\\$`'.includes(raw[j + 1] ?? '')) j += 1;
      out += raw[j];
    }
    if (j >= raw.length) return null;
    i = j;
  }
  return out;
}
function inlineUnclear(rawWords, depth) {
  if (depth >= MAX_INLINE_DEPTH) return true;
  const parts = [];
  for (const raw of rawWords) { const u = unquoteWord(raw); if (u === null) return true; parts.push(u); }
  const inner = stripHeredocBodies(parts.join(' '));
  return inner === null || commandUnclear(inner, depth + 1);
}
// 一段简单命令的词(重定向目标已去掉):剥前缀后看命令词。
function simpleCommandUnclear(words, depth) {
  const n = words.length;
  let i = 0;
  for (;;) {
    while (i < n && (ASSIGNMENT_WORD.test(words[i]) || KEYWORD_PREFIXES.has(words[i]))) i += 1;
    if (i >= n) return false;
    const runner = Object.hasOwn(RUNNER_OPTS, words[i]) ? RUNNER_OPTS[words[i]] : null;
    if (!runner) break;
    for (i += 1; i < n && words[i].startsWith('-');) {
      const o = words[i];
      if (o === '--') { i += 1; break; }
      if (runner.describe?.has(o)) return false;
      if (runner.withArg.has(o)) { i += 2; continue; }
      if (!runner.flags.has(o) && !runner.attached?.test(o)) return true;
      i += 1;
    }
    if (runner.operand) {
      if (i >= n) return false;
      if (!runner.operand.test(words[i])) return true;
      i += 1;
    }
  }
  const w = words[i];
  if (w !== '[' && w !== '[[' && UNSAFE_WORD_CHARS.test(w)) return true;
  const name = w.slice(w.lastIndexOf('/') + 1).toLowerCase();
  if (name === 'rm' || name === 'rmdir') return true;
  const rest = words.slice(i + 1);
  if (name === 'eval') return inlineUnclear(rest, depth);
  if (!INLINE_SHELLS.has(name)) return false;
  // shell:只认 -c '命令串';从标准输入读脚本(没有脚本文件参数)认不出;跑脚本文件由命令行自己判断要不要问。
  let hasC = false; let j = 0;
  while (j < rest.length && /^[-+]/.test(rest[j])) {
    const o = rest[j];
    if (o === '--' || o === '-') { j += 1; break; }
    if (SHELL_OPTS_WITH_ARG.has(o)) { j += 2; continue; }
    if (/^-[A-Za-z]+$/.test(o) && o.includes('c')) hasC = true;
    j += 1;
  }
  return hasC ? (j >= rest.length || inlineUnclear([rest[j]], depth)) : j >= rest.length;
}
// 整条命令:按分隔符切成简单命令逐段查;引号、转义、替换并进当前词,heredoc 正文跳过。返回 true = 认不准(要确认)。
// 同一条命令里既有 $( 命令替换(含双引号里的)又有 heredoc → 认不准(9.10 第 20d 条:两者交错时这里的切分可能与 bash 不一致);
// 单引号串与带引号结束词的 heredoc 正文里的 $( 不执行,不算。第 26 条起调用方先经 stripHeredocBodies 剔除正文,能剔除的 heredoc
// 已换成 <<<_ 占位,这条规则与 closeParen 里的同类规则只兜底剔除扫描没认出的 <<。
function commandUnclear(cmd, depth) {
  const n = cmd.length;
  let words = []; let cur = ''; let inWord = false; let target = false; let pending = [];
  let sawSubst = false; let sawHeredoc = false;
  const endWord = () => {
    if (!inWord) return false;
    const w = cur; cur = ''; inWord = false;
    if (target) { target = false; return false; }
    if (w === '{' && words.length) { const bad = simpleCommandUnclear(words, depth); words = []; return bad; }
    words.push(w);
    return false;
  };
  const endCommand = () => {
    const bad = endWord() || (words.length > 0 && simpleCommandUnclear(words, depth));
    words = []; target = false;
    return bad;
  };
  for (let i = 0; i < n;) {
    const c = cmd[i];
    let end = null; // 引号、转义、替换:整段并进当前词
    if (c === "'") end = cmd.indexOf("'", i + 1);
    else if (c === '"') { end = scanDouble(cmd, i + 1, depth); if (end > i && cmd.slice(i, end).includes('$(')) sawSubst = true; }
    else if (c === '$' && cmd[i + 1] === "'") end = closeQuoted(cmd, i + 2, "'");
    else if (c === '\\') { if (cmd[i + 1] === '\n') { i += 2; continue; } end = Math.min(i + 1, n - 1); }
    else if ((c === '<' || c === '>') && cmd[i + 1] === '(') {
      end = closeParen(cmd, i + 2);
      if (end >= 0 && (depth >= MAX_INLINE_DEPTH || commandUnclear(cmd.slice(i + 2, end), depth + 1))) return true;
    } else {
      if (c === '$' && cmd[i + 1] === '(') sawSubst = true;
      end = substitutionEnd(cmd, i, depth);
    }
    if (sawSubst && sawHeredoc) return true;
    if (end !== null) {
      if (end < 0) return true;
      cur += cmd.slice(i, end + 1); inWord = true; i = end + 1; continue;
    }
    if (c === '#' && !inWord) { const k = cmd.indexOf('\n', i); i = k < 0 ? n : k; continue; } // 注释只在词首
    if (c === ' ' || c === '\t') { if (endWord()) return true; i += 1; continue; }
    if (c === '\n') {
      if (endCommand()) return true;
      i += 1;
      for (const hd of pending) { i = skipHeredoc(cmd, i, hd); if (i < 0) return true; }
      pending = [];
      continue;
    }
    if (c === '<' || c === '>' || (c === '&' && cmd[i + 1] === '>')) {
      // 重定向:紧挨在前面的纯数字是文件描述符,不算词;目标词不算命令词
      if (inWord && /^\d+$/.test(cur)) { cur = ''; inWord = false; } else if (endWord()) return true;
      if (cmd.startsWith('<<<', i)) { i += 3; target = true; continue; }
      if (cmd.startsWith('<<', i)) {
        sawHeredoc = true;
        if (sawSubst) return true;
        const hd = readHeredocDelimiter(cmd, i + 2); if (!hd) return true; pending.push(hd); i = hd.next; continue;
      }
      let k = i + 1;
      while (k < n && k < i + 3 && '<>&|'.includes(cmd[k])) k += 1;
      if (cmd[k - 1] === '&' && /[\d-]/.test(cmd[k] || '')) { while (k < n && /[\d-]/.test(cmd[k])) k += 1; i = k; continue; }
      i = k; target = true; continue;
    }
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')') { if (endCommand()) return true; i += 1; continue; }
    cur += c; inWord = true; i += 1;
  }
  return endCommand();
}

/** Bash 命令里有没有认不准的命令词(规则见本节开头);先剔除 heredoc 正文(第 26 条),剔除不了或解析出错按认不准。 */
export function bashCommandUnclear(cmd) {
  if (typeof cmd !== 'string') return true;
  try { const text = stripHeredocBodies(cmd); return text === null || commandUnclear(text, 0); } catch { return true; }
}
