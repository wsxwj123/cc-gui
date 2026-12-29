// r225:权限判定的共用纯函数。前后端共用,必须保持零 node 依赖(前端经 vite 直接引用,先例 cli-strings.js)。
// 用处:chat.js 的执行前检查(PreToolUse 回调)、canUseTool 的强制确认判定、切档重裁;前端的危险命令卡与「始终允许」隐藏。

// 危险命令清单拆成两段(合起来与改动前 chat.js / useWebSocket.js 两份正则逐项相同)。
// 文件破坏项:「接受编辑」档由执行前检查强制确认(原生 acceptEdits 会直接执行其中的 rm -r / -f 等写法)。
// format <盘符>: 原清单里有、方案两段都没点名,按「破坏数据」归这一段(偏严)。
export const FILE_DESTROY_BASH = /\brm\s+-[a-z]*[rf]|\brm\s+--(recursive|force)|\bgit\s+clean\s+-[a-z]*f|(?:^|[\s;|&(/])find\b[^\n;&|]*-delete\b|\bshred\b|\btruncate\b|\bmkfs\b|\bdd\s+if=[^\n]*of=\/dev|>\s*\/dev\/sd|\b(del|erase)\b[^\n]*\/[sq]|\brd\b[^\n]*\/s|\brmdir\b[^\n]*\/s|\bremove-item\b[^\n]*-(recurse|force)|\bformat\s+[a-z]:/i;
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
// 空白只认空格与制表符(r241 安全复审重要 1):换行本身是命令起点,起点之后与前缀词之间若也能吃换行,一串换行里每个起点都会把后面的换行
// 整段吃一遍,耗时随长度平方增长(64KB 换行串单个函数 8 秒多)。反斜杠换行续行照旧认得出:续行里的换行同样是起点,rm 从那里起算。
// 每段文字只许有一种切法(r241 安全审计致命 1):sudo 的选项若也吃单独的 --,「sudo --」就能按「sudo 带选项」与「sudo + 前缀 --」两种切法匹配,
// 认不出时回溯随组数翻倍(约 290 字符卡十几分钟,同步判定卡死后端与钩子)。所以 sudo 的选项不吃单独的 --(它只作单独的前缀词);
// 其余前缀词逐项核过没有重叠(单独的前缀词里只有 -- 以减号开头;stdbuf / timeout 的选项必带参数,不会与单独的前缀词互换)。
// r241 安全复审重要 2:前缀命令可带路径(/usr/bin/env 按 env 认,路径写法见 DELETE_PATH_PREFIX);补 busybox、setsid、doas、caffeinate,
// env、exec 补上命令词检查(RUNNER_OPTS)认的选项。逐项核过没有重叠切法:各前缀命令的选项都以减号开头且不是单独的 --,带参数的选项
// 必带参数;带路径的写法以 /、./、../、~/ 开头,赋值以字母或下划线开头,两者与选项互不相交。
const DELETE_PREFIX_COMMANDS = [
  'env(?:[ \\t]+(?:-[0iv]+|-|--(?:ignore-environment|null|debug)|-[0iv]*[uCP](?:[ \\t]+\\S+|\\S+)|--(?:unset|chdir)(?:=|[ \\t]+)\\S+))*',
  'sudo(?:[ \\t]+-(?!-(?:\\s|$))\\S+)*',
  'exec(?:[ \\t]+(?:-[cl]+|-[cl]*a(?:[ \\t]+\\S+|\\S+)))*',
  'nohup', 'noglob', 'builtin', 'coproc', 'busybox',
  'command(?:[ \\t]+-p+)*',
  'time(?:[ \\t]+-p)?',
  'timeout(?:[ \\t]+(?:--(?:foreground|preserve-status|verbose)|--(?:kill-after|signal)(?:=|[ \\t]+)\\S+|-v+(?:[ks](?:[ \\t]+\\S+|\\S+))?|-[ks](?:[ \\t]+\\S+|\\S+)))*(?:[ \\t]+--)?[ \\t]+[+-]?(?:(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?|0[xX](?:[0-9a-fA-F]+(?:\\.[0-9a-fA-F]*)?|\\.[0-9a-fA-F]+)(?:[pP][+-]?\\d+)?|inf(?:inity)?)[smhd]?',
  'nice(?:[ \\t]+(?:-n[ \\t]*-?\\d+|-[-+]?\\d+|--adjustment(?:=|[ \\t]+)-?\\d+))?',
  'stdbuf(?:[ \\t]+(?:-[ioe][ \\t]*\\S+|--(?:input|output|error)(?:=|[ \\t]+)\\S+))*',
  'setsid(?:[ \\t]+(?:-[cfw]+|--(?:ctty|fork|wait)))*',
  'doas(?:[ \\t]+(?:-[nsL]+|-[uC][ \\t]*\\S+))*',
  'caffeinate(?:[ \\t]+(?:-[dimsu]+|-[tw][ \\t]*\\S+))*',
];
// r241 安全审计重要 1:unlink、coproc rm 并进闭集(原生对它们询问,但不并进来时窄判据与危险判断都认不出,会被「本会话内允许 Bash」
// 代答、第三方「自动」档交审核模型)。find 的 -exec 系不在这条正则里,第三次安全复审起改由 bashFindExec 判(见下,不分辨引号与注释),四个判定函数都调。
// 命令名前的路径:以 /、./、../、~/ 开头,按 / 分段,段里不含空白与命令起点字符(; & | ( ) { } 反引号)。原先的 \/\S*\/ 会从每个起点
// 一直扫到词尾再回退,「(/」重复时耗时随长度平方增长;分段后每个起点最多扫到下一个起点字符为止。
const DELETE_PATH_PREFIX = '(?:(?:\\.{1,2}|~)?\\/(?:[^\\s\\/;&|(){}`]*\\/)*)?';
// 前缀:变量赋值、单独的 --、可带路径的前缀命令。
const DELETE_PREFIX_ALT = `(?:(?:[A-Za-z_][A-Za-z0-9_]*=\\S*|--|${DELETE_PATH_PREFIX}(?:${DELETE_PREFIX_COMMANDS.join('|')}))[ \\t]+)*`;
const DELETE_WORD_END = '(?=\\s|$|[;&|)`])';
export const NATIVE_AUTO_DELETE = new RegExp(
  `(?:^|[;&|({\`\\n]|\\$\\(|\\b(?:then|do|else)\\s|!\\s)[ \\t]*${DELETE_PREFIX_ALT}\\\\?${DELETE_PATH_PREFIX}(?:rm|rmdir|unlink)${DELETE_WORD_END}`,
  'i',
);
// r254(R241-13b):统一的 Bash 反斜杠换行续行前瞻,严格 O(n)。
function skipLineContinuations(cmd, idx) {
  let j = idx;
  while (j + 1 < cmd.length && cmd[j] === '\\' && cmd[j + 1] === '\n') j += 2;
  return j;
}
// 致命 2(十五轮):识别跨 \<LF> 续行拆分的 heredoc 运算符(<< / <\<LF><),排除 <<< here-string;返回运算符后位置或 -1。
function matchHeredocOp(s, i) {
  if (s[i] !== '<') return -1;
  const p2 = skipLineContinuations(s, i + 1);
  if (s[p2] !== '<') return -1;
  const p3 = skipLineContinuations(s, p2 + 1);
  if (s[p3] === '<') return -1;
  return p3;
}

// r241 + r254(R241-13b):find 的 -exec 系与 -delete 三层线性扫描,四个判定函数同口径调用。
// Pass 1 / Pass 2 延续原有不配对引号快路径(兼容残缺引号、注释提及、find . \\<LF>-exec 与反引号紧贴拆词),
// 同步补齐 $ 后跨续行前瞻、\\ 保留字面反斜杠、赋值词排除及 ; | & 跨命令重置(保留 \n 不重置以兼容 R241_13_KEEP)。
// Pass 3 执行完整引号词法 + 唯一 LIFO 统一栈 + 算术回退降级 + O(n) 同步 heredocSkips + 显式作用域栈状态机,
// 精准覆盖词中展开拆词、引号对抗、单/双引号与反引号隔离递归及带值谓词防误报。
const FIND_DELETE_FLAGS = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete']);
const FIND_DROP_CHARS = new Set(["'", '"', '`', '\\']);
const FIND_WORD_BREAKS = new Set([' ', '\t', '\n', '\r', ';', '|', '&', '(', ')', '<', '>']);
const FIND_CMD_RESETS = new Set([';', '|', '&']);
const FIND_PASS3_CMD_RESETS = new Set([';', '|', '&', '\n', '(', ')']);
const FIND_VALUE_PREDICATES = new Set([
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-lname', '-ilname',
  '-regex', '-iregex', '-regextype',
  '-type', '-xtype', '-fstype',
  '-size', '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin', '-btime', '-bmin',
  '-newer', '-anewer', '-cnewer', '-newerxy', '-used',
  '-maxdepth', '-mindepth',
  '-perm', '-user', '-uid', '-group', '-gid', '-inum', '-samefile', '-links', '-context',
  '-printf', '-fprintf', '-fprint', '-fprint0', '-fls', '-files0-from',
]);
const FIND_TWO_ARG_PREDICATES = new Set(['-fprintf']);
const FIND_PRE_PATH_FLAGS = new Set(['-h', '-l', '-p', '-o0', '-o1', '-o2', '-o3']);
const FIND_QUOTED_RECURSE_RE = /[$`\\'"]|find/i;
const FIND_MAX_RECURSE_DEPTH = 3;
const FIND_EXPAND_BUDGET = 65536;

function bashFindExecPass(cmd, backtickBreaks) {
  let word = '';
  let sawFind = false;
  const endWord = () => {
    if (!word) return false;
    const raw = word;
    const w = raw.toLowerCase();
    word = '';
    if (sawFind && FIND_DELETE_FLAGS.has(w)) return true;
    if (ASSIGNMENT_WORD.test(raw)) return false;
    let name = w.slice(w.lastIndexOf('/') + 1);
    if (name.endsWith('.exe')) name = name.slice(0, -4);
    if (name.endsWith('find')) sawFind = true;
    return false;
  };
  for (let i = 0; i < cmd.length; i += 1) {
    const c = cmd[i];
    if (c === '\\') {
      if (cmd[i + 1] === '\n') { i += 1; continue; }
      if (cmd[i + 1] === '\\') { word += '\\'; i += 1; continue; }
      continue;
    }
    if (c === '`' && backtickBreaks) {
      if (endWord()) return true;
      continue;
    }
    if (FIND_DROP_CHARS.has(c)) continue;
    if (c === '$') {
      const j = skipLineContinuations(cmd, i + 1);
      if (cmd[j] === "'" || cmd[j] === '"' || cmd[j] === '(') continue;
    }
    if (!FIND_WORD_BREAKS.has(c)) {
      word += c;
    } else {
      if (endWord()) return true;
      if (FIND_CMD_RESETS.has(c)) sawFind = false;
    }
  }
  return endWord();
}

// 阶段 A0:O(n) 单遍构建行起止与精确/去前导制表符哈希表,配合二分查找消除未闭合 heredoc 的 O(n^2) 退化。
function buildLineIndex(cmd) {
  const lines = [];
  const exactLines = new Map();
  const tabTrimLines = new Map();
  const n = cmd.length;
  let start = 0;
  while (start <= n) {
    let end = cmd.indexOf('\n', start);
    const hasLF = end >= 0;
    if (!hasLF) end = n;
    const afterLF = hasLF ? end + 1 : n;
    const idx = lines.length;
    lines.push({ start, end, afterLF });
    const raw = cmd.slice(start, end);
    let arr = exactLines.get(raw);
    if (!arr) { arr = []; exactLines.set(raw, arr); }
    arr.push(idx);
    const trimmed = raw.replace(/^\t+/, '');
    arr = tabTrimLines.get(trimmed);
    if (!arr) { arr = []; tabTrimLines.set(trimmed, arr); }
    arr.push(idx);
    if (!hasLF) break;
    start = end + 1;
  }
  return { lines, exactLines, tabTrimLines };
}

function findNextLineGt(arr, minExclusive) {
  if (!arr) return -1;
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] > minExclusive) hi = mid;
    else lo = mid + 1;
  }
  return lo < arr.length ? arr[lo] : -1;
}

// 阶段 A1:唯一 LIFO 统一栈预扫,同时产出 dollarOpen / btOpen / squoteOpen / dquoteOpen 与同步 heredocSkips / heredocBodies。
// 支持双引号内 ${...} 的 inDquote 单引号字面化(F3)、子 shell(paren) heredoc 同步跳过与 case...in...esac 模式段跟踪(I4)。
const CASE_LEAD_KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', 'time', 'coproc', 'function']);
const CASE_NON_FUNC_KEYWORDS = new Set([...CASE_LEAD_KEYWORDS, 'case', 'in', 'esac']);
// 致命 2(十轮) + 致命 3(十一轮):逐字符独立维护 wordFuncOk(排除空白/元字符/引号/展开转义符/'=')与 wordIdentOk,不受 16 字符截断影响。
const CASE_FUNC_BAD_CHAR_RE = /[ \t\r\n;|&()<>'"`$\\=]/;

function createScanCmdFrame(kind, extra) {
  return {
    kind,
    inWord: false,
    cmdStart: true,
    pendingTimeOpt: false,
    pendingCoprocName: false,
    pendingFuncName: false,
    afterForLead: false,
    afterCmdIdent: false,
    curWord: '',
    wordLen: 0,
    wordPure: true,
    wordFuncOk: true,
    wordIdentOk: true,
    caseStack: [],
    pendingHeredocs: [],
    inDquote: false,
    ...extra,
  };
}

function flushScanWord(frame) {
  if (!frame.inWord) return;
  if (frame.kind === 'root' || frame.kind === 'paren' || frame.kind === 'innerParen' || frame.kind === 'arith') {
    const cs = frame.caseStack.length > 0 ? frame.caseStack[frame.caseStack.length - 1] : null;
    const inCmdPos = cs === null || cs === 'body';
    frame.afterCmdIdent = false;
    frame.afterForLead = false;
    const w = frame.curWord;
    const isKeyword = frame.wordPure && CASE_NON_FUNC_KEYWORDS.has(w);
    const isValidFuncName = frame.wordFuncOk && frame.wordLen > 0 && !isKeyword;
    const isValidCoprocName = frame.wordIdentOk && frame.wordLen > 0 && !isKeyword;
    if (frame.wordPure) {
      if (w === 'case' && frame.cmdStart && inCmdPos) {
        frame.caseStack.push('header');
        frame.cmdStart = false;
        frame.pendingTimeOpt = false;
        frame.pendingCoprocName = false;
        frame.pendingFuncName = false;
      } else if (cs === 'header' && w === 'in') {
        frame.caseStack[frame.caseStack.length - 1] = 'patternStart';
        frame.cmdStart = true;
        frame.pendingTimeOpt = false;
        frame.pendingCoprocName = false;
        frame.pendingFuncName = false;
      } else if ((cs === 'patternStart' || cs === 'body') && w === 'esac' && frame.cmdStart) {
        frame.caseStack.pop();
        frame.cmdStart = false;
        frame.pendingTimeOpt = false;
        frame.pendingCoprocName = false;
        frame.pendingFuncName = false;
      } else if (inCmdPos && frame.cmdStart && w === 'for') {
        frame.afterForLead = true;
        frame.cmdStart = false;
        frame.pendingTimeOpt = false;
        frame.pendingCoprocName = false;
        frame.pendingFuncName = false;
      } else if (inCmdPos && frame.cmdStart && w === 'time') {
        frame.pendingTimeOpt = true;
        frame.pendingCoprocName = false;
        frame.pendingFuncName = false;
      } else if (inCmdPos && frame.cmdStart && w === 'coproc') {
        frame.pendingCoprocName = true;
        frame.pendingTimeOpt = false;
        frame.pendingFuncName = false;
      } else if (inCmdPos && frame.cmdStart && w === 'function') {
        frame.pendingFuncName = true;
        frame.pendingTimeOpt = false;
        frame.pendingCoprocName = false;
      } else if (inCmdPos && frame.pendingTimeOpt && (w === '-p' || w === '--')) {
        frame.pendingTimeOpt = false;
      } else if (inCmdPos && frame.pendingFuncName && isValidFuncName) {
        frame.pendingFuncName = false;
        frame.afterCmdIdent = true;
      } else if (inCmdPos && frame.pendingCoprocName && isValidCoprocName) {
        frame.pendingCoprocName = false;
      } else {
        frame.pendingTimeOpt = false;
        frame.pendingCoprocName = false;
        frame.pendingFuncName = false;
        if (cs === 'patternStart') frame.caseStack[frame.caseStack.length - 1] = 'patternCont';
        if (frame.cmdStart && !(inCmdPos && CASE_LEAD_KEYWORDS.has(w))) {
          if (inCmdPos && isValidFuncName) frame.afterCmdIdent = true;
          frame.cmdStart = false;
        }
      }
    } else if (inCmdPos && frame.pendingFuncName && isValidFuncName) {
      frame.pendingFuncName = false;
      frame.afterCmdIdent = true;
    } else if (inCmdPos && frame.pendingCoprocName && isValidCoprocName) {
      frame.pendingCoprocName = false;
    } else if (inCmdPos && frame.cmdStart && isValidFuncName) {
      frame.pendingTimeOpt = false;
      frame.pendingCoprocName = false;
      frame.pendingFuncName = false;
      frame.afterCmdIdent = true;
      frame.cmdStart = false;
    } else {
      frame.pendingTimeOpt = false;
      frame.pendingCoprocName = false;
      frame.pendingFuncName = false;
      if (cs === 'patternStart') frame.caseStack[frame.caseStack.length - 1] = 'patternCont';
      frame.cmdStart = false;
    }
  }
  frame.inWord = false;
  frame.curWord = '';
  frame.wordLen = 0;
  frame.wordPure = true;
  frame.wordFuncOk = true;
  frame.wordIdentOk = true;
}

function buildExpansionMaps(cmd) {
  const n = cmd.length;
  const dollarOpen = new Map();
  const btOpen = new Map();
  const squoteOpen = new Map();
  const dquoteOpen = new Map();
  const heredocSkips = new Map();
  const heredocBodies = new Map();
  const lineIndex = (cmd.includes('<<') || cmd.includes('<\\\n')) ? buildLineIndex(cmd) : null;
  let curLine = 0;
  let hasUnclosedCaseParen = false;
  let hasBadHeredoc = false;
  let cmdArithBudget = n * 2 + 64;
  // 致命 2(十七/十八轮):轻量判断命令位 (( 是否配对闭合为连续 '))' 算术命令,
  // 预算耗尽/未闭合/遇 $' 或双引号内展开/非简单 ${...} 一律返回 { kind: 'fail' } fail-closed(绝不 fail-open)。
  const findCmdArithClose = (startPos) => {
    let depth = 1;
    let k = startPos;
    while (k < n) {
      cmdArithBudget -= 1;
      if (cmdArithBudget < 0) return { kind: 'fail' };
      const ch = cmd[k];
      if (ch === '\\') { k += 2; continue; }
      if (ch === '$') {
        const j = skipLineContinuations(cmd, k + 1);
        if (cmd[j] === "'" || cmd[j] === '[') return { kind: 'fail' };
        if (cmd[j] === '{') {
          let q = j + 1;
          while (q < n && /[A-Za-z0-9_]/.test(cmd[q])) {
            cmdArithBudget -= 1;
            if (cmdArithBudget < 0) return { kind: 'fail' };
            q += 1;
          }
          if (q >= n || cmd[q] !== '}') return { kind: 'fail' };
          k = q + 1;
          continue;
        }
        if (cmd[j] === '(') return { kind: 'fail' };
        k += 1;
        continue;
      }
      if (ch === "'") {
        const end = cmd.indexOf("'", k + 1);
        if (end < 0) return { kind: 'fail' };
        cmdArithBudget -= (end - k);
        if (cmdArithBudget < 0) return { kind: 'fail' };
        k = end + 1;
        continue;
      }
      if (ch === '"') {
        let q = k + 1;
        let closed = false;
        while (q < n) {
          cmdArithBudget -= 1;
          if (cmdArithBudget < 0) return { kind: 'fail' };
          if (cmd[q] === '\\') { q += 2; continue; }
          if (cmd[q] === '`') return { kind: 'fail' };
          if (cmd[q] === '$') {
            const dj = skipLineContinuations(cmd, q + 1);
            if (cmd[dj] === '{' || cmd[dj] === '(' || cmd[dj] === '[') return { kind: 'fail' };
          }
          if (cmd[q] === '"') { closed = true; q += 1; break; }
          q += 1;
        }
        if (!closed) return { kind: 'fail' };
        k = q;
        continue;
      }
      if (ch === '`') {
        const end = closeQuoted(cmd, k + 1, '`');
        if (end < 0) return { kind: 'fail' };
        cmdArithBudget -= (end - k);
        if (cmdArithBudget < 0) return { kind: 'fail' };
        k = end + 1;
        continue;
      }
      if (ch === '(') { depth += 1; k += 1; continue; }
      if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          const nextParen = skipLineContinuations(cmd, k + 1);
          if (cmd[nextParen] === ')') return { kind: 'arith', innerClose: k, outerClose: nextParen };
          return null;
        }
        k += 1;
        continue;
      }
      k += 1;
    }
    return { kind: 'fail' };
  };
  const frames = [createScanCmdFrame('root')];

  for (let i = 0; i < n;) {
    const top = frames[frames.length - 1];
    const c = cmd[i];

    if (top.kind === 'squote') {
      if (c === "'") {
        frames.pop();
        squoteOpen.set(top.openPos, i);
      }
      i += 1;
      continue;
    }

    if (top.kind === 'ansisquote') {
      if (c === '\\') { i += (i + 1 < n ? 2 : 1); continue; }
      if (c === "'") frames.pop();
      i += 1;
      continue;
    }

    if (top.kind === 'bt') {
      if (c === '\\') {
        const nx = cmd[i + 1];
        if (nx === '\\' || nx === '$' || nx === '`' || nx === '"' || nx === '\n') { i += 2; continue; }
      }
      if (c === '`') {
        frames.pop();
        btOpen.set(top.openPos, i);
      }
      i += 1;
      continue;
    }

    if (top.kind === 'dquote') {
      if (c === '\\') { i += (i + 1 < n ? 2 : 1); continue; }
      if (c === '"') {
        frames.pop();
        dquoteOpen.set(top.openPos, i);
        i += 1;
        continue;
      }
      if (c === '`') {
        frames.push({ kind: 'bt', openPos: i });
        i += 1;
        continue;
      }
      if (c === '$') {
        const j = skipLineContinuations(cmd, i + 1);
        if (cmd[j] === '(') {
          const k = skipLineContinuations(cmd, j + 1);
          if (cmd[k] === '(') {
            frames.push(createScanCmdFrame('arith', { dollarPos: i, openPos: j, innerOpenPos: k }));
            i = k + 1;
          } else {
            frames.push(createScanCmdFrame('paren', { dollarPos: i, openPos: j }));
            i = j + 1;
          }
          continue;
        }
        if (cmd[j] === '{') {
          frames.push(createScanCmdFrame('brace', { dollarPos: i, openPos: j, inDquote: true }));
          i = j + 1;
          continue;
        }
        if (cmd[j] === '[') {
          frames.push(createScanCmdFrame('bracket', { dollarPos: i, openPos: j }));
          i = j + 1;
          continue;
        }
      }
      i += 1;
      continue;
    }

    // 非引号作用域:'root' / 'paren' / 'arith' / 'brace' / 'bracket' / 'innerParen'
    // 致命 2(十轮):arith 帧同步追踪 caseStack、词首 # 注释(16#ff 必在 inWord===true)与带闭合行 heredoc(不误伤 $(( 1 << 2 )))
    if (top.kind === 'cmdArith' && i === top.closeInner) {
      frames.pop();
      i = top.closeOuter + 1;
      continue;
    }

    const isCmdCtx = top.kind === 'root' || top.kind === 'paren' || top.kind === 'innerParen';
    const isCaseCtx = isCmdCtx || top.kind === 'arith';

    if (c === '\\') {
      if (cmd[i + 1] === '\n') { i += 2; continue; }
      top.inWord = true;
      top.wordPure = false;
      top.wordFuncOk = false;
      top.wordIdentOk = false;
      top.wordLen += 1;
      i += (i + 1 < n ? 2 : 1);
      continue;
    }

    // 命令上下文与 arith 帧词首触发 # 注释(合法算术进制如 16#ff 必有 top.inWord === true)
    if (c === '#' && !top.inWord && isCaseCtx) {
      const nl = cmd.indexOf('\n', i);
      i = nl < 0 ? n : nl;
      continue;
    }

    // root / paren / innerParen / arith 帧同步 heredoc 登记与行末消费(arith 仅认同行含换行且后续存在闭合行的非纯数字定界符)
    if (isCaseCtx && lineIndex) {
      const hdOpEnd = c === '<' ? matchHeredocOp(cmd, i) : -1;
      if (hdOpEnd >= 0) {
        flushScanWord(top);
        const hd = readHeredocDelimiter(cmd, hdOpEnd, true);
        if (hd) {
          let acceptHd = true;
          if (top.kind === 'arith') {
            // 致命 5(十二轮):只要同行含换行且后续存在匹配闭合行,<<1 / <<-1 同样按 heredoc 登记(无闭合行 $(( 1 << 2 )) 仍不误判)
            if (cmd.indexOf('\n', hd.next) < 0) {
              acceptHd = false;
            } else {
              while (curLine < lineIndex.lines.length && lineIndex.lines[curLine].end < i) curLine += 1;
              const table = hd.dash ? lineIndex.tabTrimLines : lineIndex.exactLines;
              acceptHd = findNextLineGt(table.get(hd.delim), curLine) >= 0;
            }
          }
          if (acceptHd) {
            top.pendingHeredocs.push(hd);
            i = hd.next;
          } else {
            i = hdOpEnd;
          }
        } else {
          if (top.kind !== 'arith') hasBadHeredoc = true;
          i = hdOpEnd;
        }
        continue;
      }
      if (c === '\n' && top.pendingHeredocs.length > 0) {
        flushScanWord(top);
        const hcs = top.caseStack.length > 0 ? top.caseStack[top.caseStack.length - 1] : null;
        if (hcs !== 'header' && hcs !== 'patternCont') {
          top.cmdStart = true;
          top.pendingTimeOpt = false;
          top.pendingCoprocName = false;
        }
        while (curLine < lineIndex.lines.length && lineIndex.lines[curLine].end < i) curLine += 1;
        let searchFromLine = curLine;
        let lastBodyEnd = i + 1;
        const bodies = [];
        for (let h = 0; h < top.pendingHeredocs.length; h += 1) {
          const hd = top.pendingHeredocs[h];
          const table = hd.dash ? lineIndex.tabTrimLines : lineIndex.exactLines;
          const endLine = findNextLineGt(table.get(hd.delim), searchFromLine);
          if (endLine < 0) break;
          const bodyStart = h === 0 ? i + 1 : lastBodyEnd;
          const bodyEnd = lineIndex.lines[endLine].start;
          bodies.push([bodyStart, bodyEnd]);
          searchFromLine = endLine;
          lastBodyEnd = lineIndex.lines[endLine].afterLF;
        }
        top.pendingHeredocs = [];
        if (bodies.length > 0) {
          heredocSkips.set(i, lastBodyEnd);
          heredocBodies.set(i, bodies);
          i = lastBodyEnd;
          continue;
        }
        i += 1;
        continue;
      }
    }

    // case 分支终止符 ;; / ;& / ;;&(含 arith 帧)
    if (isCaseCtx && c === ';' && (cmd[i + 1] === ';' || cmd[i + 1] === '&')) {
      flushScanWord(top);
      if (top.caseStack.length > 0 && top.caseStack[top.caseStack.length - 1] === 'body') {
        top.caseStack[top.caseStack.length - 1] = 'patternStart';
      }
      top.cmdStart = true;
      top.pendingTimeOpt = false;
      top.pendingCoprocName = false;
      top.pendingFuncName = false;
      top.afterCmdIdent = false;
      i += (cmd[i + 1] === ';' && cmd[i + 2] === '&') ? 3 : 2;
      continue;
    }

    // 闭合符:严格匹配栈顶 LIFO(含 case 模式段 ) 不弹外层 paren / 不误降级 arith)
    if (c === ')') {
      flushScanWord(top);
      if (isCaseCtx && top.caseStack.length > 0) {
        const cs = top.caseStack[top.caseStack.length - 1];
        if (cs === 'patternStart' || cs === 'patternCont') {
          top.caseStack[top.caseStack.length - 1] = 'body';
          top.cmdStart = true;
          i += 1;
          continue;
        }
      }
      if (top.kind === 'arith') {
        const nextPos = skipLineContinuations(cmd, i + 1);
        if (cmd[nextPos] === ')') {
          if (top.caseStack.length > 0) hasUnclosedCaseParen = true;
          frames.pop();
          dollarOpen.set(top.dollarPos, { openPos: top.innerOpenPos, closePos: nextPos, kind: '((' });
          const parent = frames[frames.length - 1];
          parent.inWord = true;
          parent.wordPure = false;
          parent.wordFuncOk = false;
          i = nextPos + 1;
        } else {
          // $((...);...) 非紧邻双闭合:原地降级为命令替换 'paren',保留已有 caseStack
          top.kind = 'paren';
          top.inWord = false;
          top.cmdStart = true;
          i += 1;
        }
        continue;
      }
      if (top.kind === 'paren') {
        if (top.caseStack.length > 0) hasUnclosedCaseParen = true;
        frames.pop();
        dollarOpen.set(top.dollarPos, { openPos: top.openPos, closePos: i, kind: '(' });
        const parent = frames[frames.length - 1];
        parent.inWord = true;
        parent.wordPure = false;
        parent.wordFuncOk = false;
        i += 1;
        continue;
      }
      if (top.kind === 'innerParen') {
        if (top.caseStack.length > 0) hasUnclosedCaseParen = true;
        frames.pop();
        const parent = frames[frames.length - 1];
        if (top.restoreCmdStart) {
          const parentIsCase = parent.kind === 'root' || parent.kind === 'paren' || parent.kind === 'innerParen' || parent.kind === 'arith';
          const pcs = (parentIsCase && parent.caseStack.length > 0) ? parent.caseStack[parent.caseStack.length - 1] : null;
          if (pcs !== 'header' && pcs !== 'patternCont') {
            parent.cmdStart = true;
            parent.pendingTimeOpt = false;
            parent.pendingCoprocName = false;
            parent.pendingFuncName = false;
            parent.afterCmdIdent = false;
          }
        }
        i += 1;
        continue;
      }
      const rcs = (isCaseCtx && top.caseStack.length > 0) ? top.caseStack[top.caseStack.length - 1] : null;
      if (rcs !== 'header' && rcs !== 'patternCont') {
        top.cmdStart = true;
        top.pendingTimeOpt = false;
        top.pendingCoprocName = false;
        top.pendingFuncName = false;
      }
      i += 1;
      continue;
    }

    if (c === '}') {
      if (top.kind === 'brace') {
        frames.pop();
        dollarOpen.set(top.dollarPos, { openPos: top.openPos, closePos: i, kind: '{' });
        const parent = frames[frames.length - 1];
        parent.inWord = true;
        parent.wordPure = false;
        parent.wordFuncOk = false;
        parent.wordIdentOk = false;
        parent.wordLen += 1;
        i += 1;
        continue;
      }
      top.afterCmdIdent = false;
      top.inWord = true;
      top.wordPure = false;
      top.wordIdentOk = false;
      top.wordLen += 1;
      i += 1;
      continue;
    }

    if (c === ']') {
      if (top.kind === 'bracket') {
        frames.pop();
        dollarOpen.set(top.dollarPos, { openPos: top.openPos, closePos: i, kind: '[' });
        const parent = frames[frames.length - 1];
        parent.inWord = true;
        parent.wordPure = false;
        parent.wordFuncOk = false;
        parent.wordIdentOk = false;
        parent.wordLen += 1;
        i += 1;
        continue;
      }
      top.afterCmdIdent = false;
      top.inWord = true;
      top.wordPure = false;
      top.wordIdentOk = false;
      top.wordLen += 1;
      i += 1;
      continue;
    }

    // 内部辅助括号压栈(建议 1:仅 !wasInWord 时识别 case 模式可选前导 '(',避免 @(a) extglob 误判;致命 2:仅命令首子 shell、func() 或 func () 恢复 cmdStart)
    if (c === '(') {
      const wasInWord = top.inWord;
      const wasCmdStart = top.cmdStart;
      const wasAfterForLead = top.afterForLead;
      const wasForTight = wasInWord && wasCmdStart && top.wordPure && top.curWord === 'for';
      const wasAfterCmdIdent = top.afterCmdIdent;
      const prevChar = i > 0 ? cmd[i - 1] : '';
      const wasFuncAtCmdStart = wasInWord && wasCmdStart && top.wordFuncOk
        && top.wordLen > 0
        && !(top.wordPure && CASE_NON_FUNC_KEYWORDS.has(top.curWord));
      flushScanWord(top);
      top.afterCmdIdent = false;
      top.afterForLead = false;
      if (isCmdCtx && lineIndex && ((!wasInWord && (wasCmdStart || wasAfterForLead) && prevChar !== '<' && prevChar !== '>') || wasForTight)) {
        const p2 = skipLineContinuations(cmd, i + 1);
        if (cmd[p2] === '(') {
          const ca = findCmdArithClose(p2 + 1);
          if (ca) {
            if (ca.kind === 'fail') {
              hasBadHeredoc = true;
              break;
            }
            top.pendingTimeOpt = false;
            top.pendingCoprocName = false;
            top.pendingFuncName = false;
            top.cmdStart = false;
            frames.push(createScanCmdFrame('cmdArith', { closeInner: ca.innerClose, closeOuter: ca.outerClose }));
            i = p2 + 1;
            continue;
          }
        }
      }
      if (!wasInWord && isCaseCtx && top.caseStack.length > 0) {
        const cs = top.caseStack[top.caseStack.length - 1];
        if (cs === 'patternStart' || cs === 'patternCont') {
          top.caseStack[top.caseStack.length - 1] = 'patternCont';
          top.cmdStart = false;
          i += 1;
          continue;
        }
      }
      const restoreCmdStart = (!wasInWord && (wasCmdStart || wasAfterCmdIdent) && prevChar !== '<' && prevChar !== '>') || wasFuncAtCmdStart;
      if (top.kind === 'paren' || top.kind === 'arith' || top.kind === 'innerParen') {
        top.pendingTimeOpt = false;
        top.pendingCoprocName = false;
        top.pendingFuncName = false;
        frames.push(createScanCmdFrame('innerParen', { restoreCmdStart }));
      } else if (restoreCmdStart) {
        top.cmdStart = true;
        top.pendingTimeOpt = false;
        top.pendingCoprocName = false;
        top.pendingFuncName = false;
      }
      i += 1;
      continue;
    }

    // 引号与反引号开启(F3:双引号内 ${...} 中单引号按字面字符处理,不压 squote;裸 '{' 走普通词累积以识别命令组 '{ case ... }')
    if (c === "'") {
      top.inWord = true;
      top.wordPure = false;
      top.wordFuncOk = false;
      top.wordIdentOk = false;
      top.wordLen += 1;
      if (!(top.kind === 'brace' && top.inDquote)) {
        frames.push({ kind: 'squote', openPos: i });
      }
      i += 1;
      continue;
    }
    if (c === '"') {
      top.inWord = true;
      top.wordPure = false;
      top.wordFuncOk = false;
      top.wordIdentOk = false;
      top.wordLen += 1;
      frames.push({ kind: 'dquote', openPos: i });
      i += 1;
      continue;
    }
    if (c === '`') {
      top.inWord = true;
      top.wordPure = false;
      top.wordFuncOk = false;
      top.wordIdentOk = false;
      top.wordLen += 1;
      frames.push({ kind: 'bt', openPos: i });
      i += 1;
      continue;
    }

    // $ 展开开启(含跨续行前瞻)
    if (c === '$') {
      top.inWord = true;
      top.wordPure = false;
      top.wordFuncOk = false;
      top.wordIdentOk = false;
      top.wordLen += 1;
      const j = skipLineContinuations(cmd, i + 1);
      if (cmd[j] === '(') {
        const k = skipLineContinuations(cmd, j + 1);
        if (cmd[k] === '(') {
          frames.push(createScanCmdFrame('arith', { dollarPos: i, openPos: j, innerOpenPos: k }));
          i = k + 1;
        } else {
          frames.push(createScanCmdFrame('paren', { dollarPos: i, openPos: j }));
          i = j + 1;
        }
        continue;
      }
      if (cmd[j] === '{') {
        const inheritDquote = top.kind === 'brace' ? top.inDquote : false;
        frames.push(createScanCmdFrame('brace', { dollarPos: i, openPos: j, inDquote: inheritDquote }));
        i = j + 1;
        continue;
      }
      if (cmd[j] === '[') {
        frames.push(createScanCmdFrame('bracket', { dollarPos: i, openPos: j }));
        i = j + 1;
        continue;
      }
      if (cmd[j] === "'") {
        // 致命 1(十五轮):双引号内 ${...} 中 $'...' 不作 ANSI-C 引号,按普通字符继续扫描内层展开
        if (!(top.kind === 'brace' && top.inDquote)) {
          frames.push({ kind: 'ansisquote' });
          i = j + 1;
          continue;
        }
        i += 1;
        continue;
      }
      if (cmd[j] === '"') {
        frames.push({ kind: 'dquote', openPos: j });
        i = j + 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (FIND_WORD_BREAKS.has(c)) {
      flushScanWord(top);
      if (c !== ' ' && c !== '\t') {
        top.afterCmdIdent = false;
        top.afterForLead = false;
      }
      const cs = (isCaseCtx && top.caseStack.length > 0) ? top.caseStack[top.caseStack.length - 1] : null;
      if (cs === 'patternStart' && c === '|') {
        top.caseStack[top.caseStack.length - 1] = 'patternCont';
        top.cmdStart = false;
        top.pendingTimeOpt = false;
        top.pendingCoprocName = false;
        top.pendingFuncName = false;
      } else if (cs === 'header' || cs === 'patternCont') {
        // 致命 2(六轮):header / patternCont 态下换行不得置 cmdStart = true
        if (c === ';' || c === '&') {
          top.cmdStart = true;
          top.pendingTimeOpt = false;
          top.pendingCoprocName = false;
          top.pendingFuncName = false;
        }
      } else if (c === ';' || c === '&' || c === '\n' || (c === '|' && cs !== 'patternStart')) {
        top.cmdStart = true;
        top.pendingTimeOpt = false;
        top.pendingCoprocName = false;
        top.pendingFuncName = false;
      }
      i += 1;
      continue;
    }

    top.afterCmdIdent = false;
    if (top.wordPure) {
      if (top.curWord.length < 16) top.curWord += c;
      else top.wordPure = false;
    }
    if (top.wordIdentOk) {
      if (top.wordLen === 0 ? !/[A-Za-z_]/.test(c) : !/[A-Za-z0-9_]/.test(c)) top.wordIdentOk = false;
    }
    if (top.wordFuncOk && CASE_FUNC_BAD_CHAR_RE.test(c)) top.wordFuncOk = false;
    top.wordLen += 1;
    top.inWord = true;
    i += 1;
  }

  for (let f = 1; f < frames.length; f += 1) {
    const fr = frames[f];
    if ((fr.kind === 'paren' || fr.kind === 'innerParen' || fr.kind === 'arith') && fr.caseStack && fr.caseStack.length > 0) {
      hasUnclosedCaseParen = true;
      break;
    }
  }
  return { dollarOpen, btOpen, squoteOpen, dquoteOpen, heredocSkips, heredocBodies, hasUnclosedCaseParen, hasBadHeredoc };
}

function partsMatchExact(parts, target) {
  const m = parts.length;
  if (m === 1) return parts[0] === target;
  if (!target.startsWith(parts[0]) || !target.endsWith(parts[m - 1])) return false;
  let pos = parts[0].length;
  const endLimit = target.length - parts[m - 1].length;
  if (pos > endLimit) return false;
  for (let k = 1; k < m - 1; k += 1) {
    const idx = target.indexOf(parts[k], pos);
    if (idx < 0 || idx + parts[k].length > endLimit) return false;
    pos = idx + parts[k].length;
  }
  return true;
}

function partsCanEndWithFind(baseParts, minMatched = 2, target = 'find') {
  const m = baseParts.length;
  if (m <= 1) return false;
  const last = baseParts[m - 1];
  if (!target.endsWith(last)) return false;
  let right = target.length - last.length;
  let matched = last.length;
  for (let k = m - 2; k >= 1; k -= 1) {
    const seg = baseParts[k];
    if (right < seg.length) return false;
    const idx = target.lastIndexOf(seg, right - seg.length);
    if (idx < 0) return false;
    right = idx;
    matched += seg.length;
  }
  const first = baseParts[0];
  const rem = target.slice(0, right);
  const maxLen = Math.min(first.length, rem.length);
  for (let len = maxLen; len > 0; len -= 1) {
    const suf = first.slice(first.length - len);
    if (rem.startsWith(suf)) {
      matched += len;
      break;
    }
  }
  return matched >= minMatched;
}

// 致命 1(八轮):结构化封闭前提——仅整条输入为唯一单条简单 find 命令(无前置命令/分隔符/赋值前缀)时才允许只读路径替换放行,
// 且 dirname/realpath/readlink 路径参数彻底禁止 '-' 字符(除白名单选项本身),从根源终结 IFS/GIT_*/cd 污染。
const SAFE_GIT_REV_PARSE_FLAGS = new Set([
  '--show-toplevel', '--absolute-git-dir',
  '--show-prefix', '--show-cdup', '--show-superproject-working-tree',
  '--is-inside-work-tree', '--is-bare-repository', '-q', '--quiet',
]);
const SAFE_PATH_TOKEN_RE = /^[A-Za-z0-9._/@:+]+$/;
const SAFE_ANCHORED_PATH_RE = /^(?:\/|\.{1,2}\/)[A-Za-z0-9._/@:+]*$/;
function isSafeReadOnlyPathSub(inner, isCleanSingleFind) {
  if (!isCleanSingleFind) return false;
  const s = inner.trim();
  if (!s || /[;|&<>`'"\\*?[\]$\n\r()]/.test(s)) return false;
  const toks = s.split(/[ \t]+/);
  const head = toks[0].replace(/^\/(?:usr\/)?bin\//, '');
  if (head === 'pwd') {
    for (let k = 1; k < toks.length; k += 1) {
      if (toks[k] !== '-L' && toks[k] !== '-P') return false;
    }
    return true;
  }
  if (head === 'dirname') {
    return toks.length === 2 && SAFE_ANCHORED_PATH_RE.test(toks[1]);
  }
  if (head === 'realpath') {
    if (toks.length === 2) return SAFE_PATH_TOKEN_RE.test(toks[1]);
    if (toks.length === 3 && (toks[1] === '-e' || toks[1] === '-m')) {
      return SAFE_PATH_TOKEN_RE.test(toks[2]);
    }
    return false;
  }
  if (head === 'readlink') {
    return toks.length === 3
      && (toks[1] === '-f' || toks[1] === '-e')
      && SAFE_PATH_TOKEN_RE.test(toks[2]);
  }
  if (head === 'git' && toks[1] === 'rev-parse' && toks.length >= 3) {
    for (let k = 2; k < toks.length; k += 1) {
      if (!SAFE_GIT_REV_PARSE_FLAGS.has(toks[k])) return false;
    }
    return true;
  }
  return false;
}

// 建议 1(五轮):隔离递归统一入口,depth >= FIND_MAX_RECURSE_DEPTH 直接保守 fail-closed 返回 true。
function recurseFind(text, depth, budget) {
  if (!FIND_QUOTED_RECURSE_RE.test(text)) return false;
  if (depth >= FIND_MAX_RECURSE_DEPTH) return true;
  return bashFindExecExpanded(text, depth + 1, budget);
}

function createExpandFrame(closePos, kind) {
  return {
    closePos,
    kind,
    inDquote: false,
    quote: null,
    quoteStart: -1,
    dquoteRawLit: '',
    dquoteHasOtherLit: false,
    sawFind: false,
    sawFindPathArg: false,
    hadPriorCmdReset: false,
    hadEnvAssignPrefix: false,
    atCmdStart: true,
    inRunnerPrefix: false,
    activeRunner: null,
    runnerExpectArg: false,
    runnerConsumedOperand: false,
    runnerOptsDone: false,
    sawCmdPosSubExp: false,
    predArgRemain: 0,
    hadSub: false,
    hadMultiWord: false,
    braceSafeUntil: -1,
    parts: [''],
    skeletonLen: 0,
    inWord: false,
    hasAnyExp: false,
    hasSubExp: false,
    wordHasUnquotedAnyExp: false,
    wordHasUnquotedSubExp: false,
    wordSubCount: 0,
    wordSafePathSub: true,
    quoteSegCount: 0,
    hasUnquotedInWord: false,
    wordJoined: '',
  };
}

function resetExpandCommand(frame) {
  frame.hadPriorCmdReset = true;
  frame.atCmdStart = true;
  frame.inRunnerPrefix = false;
  frame.activeRunner = null;
  frame.runnerExpectArg = false;
  frame.runnerConsumedOperand = false;
  frame.runnerOptsDone = false;
  frame.sawFind = false;
  frame.sawFindPathArg = false;
  frame.sawCmdPosSubExp = false;
  frame.predArgRemain = 0;
}

function appendExpandChar(frame, ch) {
  frame.inWord = true;
  frame.parts[frame.parts.length - 1] += ch;
  frame.skeletonLen += ch.length;
  frame.wordJoined += ch;
}

function markExpandSlot(frame, isSub) {
  frame.inWord = true;
  frame.hasAnyExp = true;
  if (isSub) {
    frame.hasSubExp = true;
    frame.wordJoined += '$(:)';
  }
  if (frame.parts.length === 1 || frame.parts[frame.parts.length - 1] !== '') {
    frame.parts.push('');
  }
}

function endExpandedWord(frame, depth, budget) {
  if (!frame.inWord) return false;
  const rawParts = frame.parts;
  const skeletonLen = frame.skeletonLen;
  const hasAnyExp = frame.hasAnyExp;
  const hasSubExp = frame.hasSubExp;
  const wordHasUnquotedAnyExp = frame.wordHasUnquotedAnyExp;
  const wordHasUnquotedSubExp = frame.wordHasUnquotedSubExp;
  const wordSubCount = frame.wordSubCount;
  const wordSafePathSub = frame.wordSafePathSub;
  const quoteSegCount = frame.quoteSegCount;
  const hasUnquotedInWord = frame.hasUnquotedInWord;
  const wordJoined = frame.wordJoined;
  frame.parts = [''];
  frame.skeletonLen = 0;
  frame.inWord = false;
  frame.hasAnyExp = false;
  frame.hasSubExp = false;
  frame.wordHasUnquotedAnyExp = false;
  frame.wordHasUnquotedSubExp = false;
  frame.wordSubCount = 0;
  frame.wordSafePathSub = true;
  frame.quoteSegCount = 0;
  frame.hasUnquotedInWord = false;
  frame.wordJoined = '';

  // F2:相邻引号拼词(含标准 '\'' 转义与混拼)递归检查解码后的完整词
  if (
    (quoteSegCount >= 2 || (quoteSegCount >= 1 && hasUnquotedInWord))
    && recurseFind(wordJoined, depth, budget)
  ) {
    return true;
  }

  const rawSkeleton = rawParts.join('');
  const lowerParts = rawParts.map((p) => p.toLowerCase());
  const skeleton = lowerParts.join('');
  const inPredArg = frame.predArgRemain > 0;
  if (inPredArg) frame.predArgRemain -= 1;
  const hadFindBefore = frame.sawFind || frame.sawCmdPosSubExp;

  // 致命 1(九/十二轮):
  // ① find 全参数位未引号命令替换/非纯变量展开仅放行单条简单 find 首参已知只读路径查询;
  // ② 非单条简单命令(前置赋值/多语句)中任意参数位未引号纯变量展开按潜在 IFS 拆词直接拦截。
  const cleanSingle = depth === 0 && frame.kind === 'root' && !frame.hadPriorCmdReset && !frame.hadEnvAssignPrefix;
  if ((frame.sawFind || frame.sawCmdPosSubExp) && wordHasUnquotedSubExp) {
    const isAllowedUnquotedPathSub = frame.sawFind && !frame.sawFindPathArg && !inPredArg
      && skeletonLen === 0 && wordSubCount === 1 && wordSafePathSub;
    if (!isAllowedUnquotedPathSub) return true;
  }
  if ((frame.sawFind || frame.sawCmdPosSubExp) && !cleanSingle && wordHasUnquotedAnyExp) {
    return true;
  }

  if ((frame.sawFind || frame.sawCmdPosSubExp) && skeletonLen <= 8) {
    if (FIND_DELETE_FLAGS.has(skeleton)) return true;
    if (!inPredArg && frame.sawFindPathArg && (hasSubExp || hasAnyExp)) {
      // F3 + I1 + 致命 4(十一轮):明确处于 find 表达式谓词位时,命令替换与纯变量展开同口径按空骨架或子序列匹配拦截
      if (skeletonLen === 0) return true;
      for (const target of FIND_DELETE_FLAGS) {
        if (partsMatchExact(lowerParts, target)) return true;
      }
    } else if (!inPredArg && !frame.sawFindPathArg && (hasSubExp || hasAnyExp)) {
      // 致命 1(十二轮):首参位子序列匹配对纯变量同样生效(如 find -de${x}te / find -$x);前置赋值下的纯变量空骨架(a="-delete"; find "$a")直接拦截
      if (skeletonLen === 0) {
        if (hasSubExp) {
          if (!(frame.sawFind && wordSubCount === 1 && wordSafePathSub)) return true;
        } else if (!cleanSingle) {
          return true;
        }
      } else {
        for (const target of FIND_DELETE_FLAGS) {
          if (partsMatchExact(lowerParts, target)) return true;
        }
      }
    }
  }

  // F3 + 致命 1(十轮):-D 与带值谓词必须无任何展开(!hasAnyExp)且精确匹配 rawSkeleton,防 "-$(printf no)user" 吞后续参数
  const isDebugOpt = frame.sawFind && !frame.sawFindPathArg && !inPredArg && !hasAnyExp && rawSkeleton === '-D';
  if (isDebugOpt) {
    frame.predArgRemain = 1;
  } else if (frame.sawFind && !inPredArg && !hasAnyExp && FIND_VALUE_PREDICATES.has(rawSkeleton)) {
    frame.predArgRemain = FIND_TWO_ARG_PREDICATES.has(rawSkeleton) ? 2 : 1;
  }

  if (hadFindBefore && !frame.sawFindPathArg && !inPredArg && !FIND_PRE_PATH_FLAGS.has(skeleton) && !isDebugOpt) {
    frame.sawFindPathArg = true;
  }

  if (frame.atCmdStart) {
    // 重要 1(十二轮):runnerExpectArg 优先于 ASSIGNMENT_WORD,防 exec -a a=b / env -C a=b 误判为赋值
    if (frame.inRunnerPrefix && frame.runnerExpectArg) {
      frame.runnerExpectArg = false;
      return false;
    }
    if (ASSIGNMENT_WORD.test(rawParts[0])) {
      frame.hadEnvAssignPrefix = true;
      return false;
    }
    if (frame.inRunnerPrefix) {
      const runner = frame.activeRunner;
      if (skeleton === '--' && !frame.runnerOptsDone) {
        if (runner && runner.operand && !frame.runnerConsumedOperand) {
          // I4:timeout -- 5 遇到 -- 后仍需消费紧邻的 1 个时长位置参数
          frame.runnerOptsDone = true;
        } else {
          frame.inRunnerPrefix = false;
          frame.activeRunner = null;
        }
        return false;
      }
      if (!frame.runnerOptsDone && rawSkeleton.startsWith('-') && !hasSubExp) {
        // 重要 1(十/十一轮):按原始大小写查 runner.withArg,并支持合并短选项(如 env -iu / env -iC / exec -ca)
        if (runner) {
          if (runner.withArg.has(rawSkeleton)) {
            frame.runnerExpectArg = true;
          } else if (rawSkeleton.length >= 3 && rawSkeleton[1] !== '-') {
            let allFlagsBeforeTail = true;
            for (let q = 1; q < rawSkeleton.length - 1; q += 1) {
              if (!runner.flags.has('-' + rawSkeleton[q])) { allFlagsBeforeTail = false; break; }
            }
            if (allFlagsBeforeTail && runner.withArg.has('-' + rawSkeleton[rawSkeleton.length - 1])) {
              frame.runnerExpectArg = true;
            }
          }
        }
        return false;
      }
      if (runner && runner.operand && !frame.runnerConsumedOperand && runner.operand.test(skeleton)) {
        frame.runnerConsumedOperand = true;
        frame.inRunnerPrefix = false;
        frame.activeRunner = null;
        frame.runnerOptsDone = false;
        return false;
      }
      frame.inRunnerPrefix = false;
      frame.activeRunner = null;
      frame.runnerConsumedOperand = false;
      frame.runnerOptsDone = false;
    }
    if (!hasSubExp && KEYWORD_PREFIXES.has(skeleton)) return false;
    const cmdBase = skeleton.slice(skeleton.lastIndexOf('/') + 1);
    if (!hasSubExp && Object.hasOwn(RUNNER_OPTS, cmdBase)) {
      frame.inRunnerPrefix = true;
      frame.activeRunner = RUNNER_OPTS[cmdBase];
      frame.runnerExpectArg = false;
      frame.runnerConsumedOperand = false;
      frame.runnerOptsDone = false;
      return false;
    }
  }

  let lastSlashPart = -1;
  for (let p = lowerParts.length - 1; p >= 0; p -= 1) {
    if (lowerParts[p].includes('/')) { lastSlashPart = p; break; }
  }
  const baseParts = lastSlashPart >= 0
    ? [lowerParts[lastSlashPart].slice(lowerParts[lastSlashPart].lastIndexOf('/') + 1), ...lowerParts.slice(lastSlashPart + 1)]
    : lowerParts.slice();
  if (baseParts[baseParts.length - 1].endsWith('.exe')) {
    baseParts[baseParts.length - 1] = baseParts[baseParts.length - 1].slice(0, -4);
  }
  const baseSkeleton = baseParts.join('');
  if (baseSkeleton.endsWith('find')) {
    frame.sawFind = true;
  } else if (hasSubExp && partsCanEndWithFind(baseParts)) {
    frame.sawFind = true;
  } else if (frame.atCmdStart && hasSubExp) {
    frame.sawCmdPosSubExp = true;
  }
  frame.atCmdStart = false;
  return false;
}

const ANSI_C_SINGLE_ESCAPES = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
  '\\': '\\', "'": "'", '"': '"', '?': '?',
};
function decodeAnsiCQuoted(cmd, start, end) {
  let out = '';
  for (let p = start; p < end;) {
    if (cmd[p] === '\\' && p + 1 < end) {
      const nx = cmd[p + 1];
      if (Object.hasOwn(ANSI_C_SINGLE_ESCAPES, nx)) {
        out += ANSI_C_SINGLE_ESCAPES[nx];
        p += 2;
        continue;
      }
      if (nx === 'x') {
        let q = p + 2;
        while (q < end && q < p + 4 && /[0-9A-Fa-f]/.test(cmd[q])) q += 1;
        out += q > p + 2 ? String.fromCharCode(parseInt(cmd.slice(p + 2, q), 16)) : '\\x';
        p = q;
        continue;
      }
      if (nx === 'u') {
        let q = p + 2;
        while (q < end && q < p + 6 && /[0-9A-Fa-f]/.test(cmd[q])) q += 1;
        out += q > p + 2 ? String.fromCodePoint(parseInt(cmd.slice(p + 2, q), 16)) : '\\u';
        p = q;
        continue;
      }
      if (nx === 'U') {
        let q = p + 2;
        while (q < end && q < p + 10 && /[0-9A-Fa-f]/.test(cmd[q])) q += 1;
        if (q > p + 2) {
          const cp = parseInt(cmd.slice(p + 2, q), 16);
          if (cp <= 0x10ffff) out += String.fromCodePoint(cp);
        } else {
          out += '\\U';
        }
        p = q;
        continue;
      }
      if (/[0-7]/.test(nx)) {
        let q = p + 1;
        while (q < end && q < p + 4 && /[0-7]/.test(cmd[q])) q += 1;
        out += String.fromCharCode(parseInt(cmd.slice(p + 1, q), 8) & 0xff);
        p = q;
        continue;
      }
      if (nx === 'c') {
        if (p + 2 < end) out += String.fromCharCode(cmd.charCodeAt(p + 2) & 0x1f);
        p = Math.min(end, p + 3);
        continue;
      }
      out += '\\' + nx;
      p += 2;
      continue;
    }
    out += cmd[p];
    p += 1;
  }
  return out;
}

// 致命 3 + 致命 1(十四轮):纯变量参数展开形态(${VAR} / ${#VAR} / ${VAR[idx]} / ${0} / ${@*#?$!-}),移除 '!' 间接展开前缀。
const PURE_BRACE_VAR_RE = /^#?(?:[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]$`;|&(){}]+\])?|[0-9]+|[@*#?$!-])$/;

// 阶段 B:显式作用域栈状态机,消费阶段 A 产出的配对表与同步 heredocSkips;共享 budget 阻断一切超线性递归。
function bashFindExecExpanded(cmd, depth, budget) {
  const n = cmd.length;
  if (budget.left < n) return true;
  budget.left -= n;
  const { dollarOpen, btOpen, squoteOpen, dquoteOpen, heredocSkips, heredocBodies, hasUnclosedCaseParen, hasBadHeredoc } = buildExpansionMaps(cmd);
  if (hasUnclosedCaseParen || hasBadHeredoc) return true;
  const stack = [createExpandFrame(n, 'root')];
  const isCleanSingleFind = (fr) => depth === 0 && fr.kind === 'root' && !fr.hadPriorCmdReset && !fr.hadEnvAssignPrefix;

  // 致命 2(十三/十四轮):按帧隔离 braceSafeUntil,严格 O(n) 检测未引号花括号展开({a,b} / {a..b},跨 \<LF> 续行),不误伤 {} 与引号内 "{a,b}"。
  const hasUnquotedBraceExpansion = (frame, startPos, limit) => {
    if (startPos < frame.braceSafeUntil) return false;
    const bstack = [];
    let p = startPos;
    while (p < limit) {
      const ch = cmd[p];
      if (ch === '\\') {
        p += (p + 1 < limit ? 2 : 1);
        continue;
      }
      if (ch === "'") {
        const end = squoteOpen.get(p);
        if (end === undefined || end >= limit) break;
        p = end + 1;
        continue;
      }
      if (ch === '"') {
        const end = dquoteOpen.get(p);
        if (end === undefined || end >= limit) break;
        p = end + 1;
        continue;
      }
      if (ch === '$') {
        if (dollarOpen.has(p)) {
          const entry = dollarOpen.get(p);
          if (entry.closePos > entry.openPos && entry.closePos < limit) {
            p = entry.closePos + 1;
            continue;
          }
        }
        const j = skipLineContinuations(cmd, p + 1);
        if (cmd[j] === "'") {
          const end = closeQuoted(cmd, j + 1, "'");
          if (end < 0 || end >= limit) break;
          p = end + 1;
          continue;
        }
        if (cmd[j] === '"') {
          const end = dquoteOpen.get(j);
          if (end === undefined || end >= limit) break;
          p = end + 1;
          continue;
        }
        p += 1;
        continue;
      }
      if (ch === '`' && btOpen.has(p)) {
        const end = btOpen.get(p);
        if (end > p && end < limit) {
          p = end + 1;
          continue;
        }
      }
      if (FIND_WORD_BREAKS.has(ch)) break;
      if (ch === '{') {
        bstack.push({ hasComma: false, hasSeq: false });
        p += 1;
        continue;
      }
      if (ch === ',' && bstack.length > 0) {
        bstack[bstack.length - 1].hasComma = true;
        p += 1;
        continue;
      }
      if (ch === '.' && bstack.length > 0) {
        const nextDot = skipLineContinuations(cmd, p + 1);
        if (nextDot < limit && cmd[nextDot] === '.') {
          bstack[bstack.length - 1].hasSeq = true;
          p = nextDot + 1;
          continue;
        }
      }
      if (ch === '}' && bstack.length > 0) {
        const btop = bstack.pop();
        if (btop.hasComma || btop.hasSeq) return true;
        p += 1;
        continue;
      }
      p += 1;
    }
    frame.braceSafeUntil = p;
    return false;
  };

  // 致命 4(十五轮) + 致命 1/重要 1(十六轮):单遍 O(n) 检测命令首词逗号型花括号列表,
  // 严格按展开槽切分 itemParts 并复用 partsCanEndWithFind,同步栈追踪嵌套花括号展开消除 O(n^2)。
  const isBraceListDangerousFind = (startPos, limit) => {
    const items = [];
    const nbStack = [];
    let bdepth = 0;
    let itemStart = -1;
    let curHasNestedBraceExp = false;
    let p = startPos;
    while (p < limit) {
      const ch = cmd[p];
      if (ch === '\\') { p += (p + 1 < limit ? 2 : 1); continue; }
      if (ch === "'") {
        const end = squoteOpen.get(p);
        if (end === undefined || end >= limit) return false;
        p = end + 1;
        continue;
      }
      if (ch === '"') {
        const end = dquoteOpen.get(p);
        if (end === undefined || end >= limit) return false;
        p = end + 1;
        continue;
      }
      if (ch === '$') {
        if (dollarOpen.has(p)) {
          const entry = dollarOpen.get(p);
          if (entry.closePos > entry.openPos && entry.closePos < limit) { p = entry.closePos + 1; continue; }
        }
        const j = skipLineContinuations(cmd, p + 1);
        if (cmd[j] === "'") {
          const end = closeQuoted(cmd, j + 1, "'");
          if (end < 0 || end >= limit) return false;
          p = end + 1;
          continue;
        }
        if (cmd[j] === '"') {
          const end = dquoteOpen.get(j);
          if (end === undefined || end >= limit) return false;
          p = end + 1;
          continue;
        }
        p += 1;
        continue;
      }
      if (ch === '`' && btOpen.has(p)) {
        const end = btOpen.get(p);
        if (end > p && end < limit) { p = end + 1; continue; }
      }
      if (FIND_WORD_BREAKS.has(ch)) return false;
      if (ch === '{') {
        if (bdepth === 0) {
          itemStart = p + 1;
          curHasNestedBraceExp = false;
        } else {
          nbStack.push({ hasComma: false, hasSeq: false });
        }
        bdepth += 1;
        p += 1;
        continue;
      }
      if (ch === ',') {
        if (bdepth === 1) {
          items.push({ s0: itemStart, s1: p, hasNestedBraceExp: curHasNestedBraceExp });
          itemStart = p + 1;
          curHasNestedBraceExp = false;
        } else if (nbStack.length > 0) {
          nbStack[nbStack.length - 1].hasComma = true;
        }
        p += 1;
        continue;
      }
      if (ch === '.' && nbStack.length > 0) {
        const nextDot = skipLineContinuations(cmd, p + 1);
        if (nextDot < limit && cmd[nextDot] === '.') {
          nbStack[nbStack.length - 1].hasSeq = true;
          p = nextDot + 1;
          continue;
        }
      }
      if (ch === '}' && bdepth > 0) {
        bdepth -= 1;
        if (bdepth === 0) {
          items.push({ s0: itemStart, s1: p, hasNestedBraceExp: curHasNestedBraceExp });
          break;
        }
        const nb = nbStack.pop();
        if (nb && (nb.hasComma || nb.hasSeq)) curHasNestedBraceExp = true;
        p += 1;
        continue;
      }
      p += 1;
    }
    if (bdepth !== 0 || items.length < 2) return false;
    let sawFindItem = false;
    for (let idx = 0; idx < items.length; idx += 1) {
      const { s0, s1, hasNestedBraceExp } = items[idx];
      const itemParts = [''];
      let itemHasExp = hasNestedBraceExp;
      const pushChar = (ch) => { itemParts[itemParts.length - 1] += ch; };
      const pushSlot = () => {
        itemHasExp = true;
        if (itemParts.length === 1 || itemParts[itemParts.length - 1] !== '') itemParts.push('');
      };
      const scanDquoteSegment = (dqOpenPos, dqClosePos) => {
        for (let r = dqOpenPos + 1; r < dqClosePos;) {
          if (cmd[r] === '\\' && r + 1 < dqClosePos) {
            if (cmd[r + 1] === '\n') { r += 2; continue; }
            if ('"\\$`'.includes(cmd[r + 1])) { pushChar(cmd[r + 1]); r += 2; continue; }
            pushChar('\\');
            pushChar(cmd[r + 1]);
            r += 2;
            continue;
          }
          if (cmd[r] === '$') {
            if (dollarOpen.has(r)) {
              const entry = dollarOpen.get(r);
              if (entry.closePos > entry.openPos && entry.closePos < dqClosePos) {
                pushSlot();
                r = entry.closePos + 1;
                continue;
              }
            }
            const dj = skipLineContinuations(cmd, r + 1);
            if (dj < dqClosePos && /[A-Za-z_]/.test(cmd[dj])) {
              let k = dj + 1;
              while (k < dqClosePos && /[A-Za-z0-9_]/.test(cmd[k])) k += 1;
              pushSlot();
              r = k;
              continue;
            }
            if (dj < dqClosePos && /^[@*#?$!0-9-]$/.test(cmd[dj])) {
              pushSlot();
              r = dj + 1;
              continue;
            }
            pushChar('$');
            r += 1;
            continue;
          }
          if (cmd[r] === '`') {
            pushSlot();
            const btEnd = btOpen.get(r);
            if (btEnd !== undefined && btEnd > r && btEnd < dqClosePos) { r = btEnd + 1; continue; }
            r += 1;
            continue;
          }
          pushChar(cmd[r]);
          r += 1;
        }
      };
      for (let q = s0; q < s1;) {
        const ch = cmd[q];
        if (ch === '\\') {
          if (cmd[q + 1] === '\n') { q += 2; continue; }
          if (q + 1 < s1) { pushChar(cmd[q + 1]); q += 2; continue; }
          q += 1;
          continue;
        }
        if (ch === "'") {
          const end = squoteOpen.get(q);
          if (end === undefined || end >= s1) break;
          pushChar(cmd.slice(q + 1, end));
          q = end + 1;
          continue;
        }
        if (ch === '"') {
          const end = dquoteOpen.get(q);
          if (end === undefined || end >= s1) break;
          scanDquoteSegment(q, end);
          q = end + 1;
          continue;
        }
        if (ch === '$') {
          if (dollarOpen.has(q)) {
            const entry = dollarOpen.get(q);
            if (entry.closePos > entry.openPos && entry.closePos < s1) {
              pushSlot();
              q = entry.closePos + 1;
              continue;
            }
          }
          const j = skipLineContinuations(cmd, q + 1);
          if (cmd[j] === "'") {
            const end = closeQuoted(cmd, j + 1, "'");
            if (end >= 0 && end < s1) { pushChar(decodeAnsiCQuoted(cmd, j + 1, end)); q = end + 1; continue; }
          }
          if (cmd[j] === '"') {
            const end = dquoteOpen.get(j);
            if (end !== undefined && end < s1) { scanDquoteSegment(j, end); q = end + 1; continue; }
          }
          if (j < s1 && /[A-Za-z_]/.test(cmd[j])) {
            let k = j + 1;
            while (k < s1 && /[A-Za-z0-9_]/.test(cmd[k])) k += 1;
            pushSlot();
            q = k;
            continue;
          }
          if (j < s1 && /^[@*#?$!0-9-]$/.test(cmd[j])) {
            pushSlot();
            q = j + 1;
            continue;
          }
          pushChar('$');
          q += 1;
          continue;
        }
        if (ch === '`') {
          pushSlot();
          const end = btOpen.get(q);
          if (end !== undefined && end > q && end < s1) { q = end + 1; continue; }
          q += 1;
          continue;
        }
        pushChar(ch);
        q += 1;
      }
      const lowerParts = itemParts.map((s) => s.toLowerCase());
      const low = lowerParts.join('');
      if (!sawFindItem) {
        let lastSlashPart = -1;
        let lastSlashIdx = -1;
        for (let bp = lowerParts.length - 1; bp >= 0; bp -= 1) {
          const sepIdx = Math.max(lowerParts[bp].lastIndexOf('/'), lowerParts[bp].lastIndexOf('\\'));
          if (sepIdx >= 0) { lastSlashPart = bp; lastSlashIdx = sepIdx; break; }
        }
        const baseParts = lastSlashPart >= 0
          ? [lowerParts[lastSlashPart].slice(lastSlashIdx + 1), ...lowerParts.slice(lastSlashPart + 1)]
          : lowerParts.slice();
        if (baseParts[baseParts.length - 1].endsWith('.exe')) {
          baseParts[baseParts.length - 1] = baseParts[baseParts.length - 1].slice(0, -4);
        }
        const baseSkeleton = baseParts.join('');
        // 致命 3(十八轮) + 重要 2(十九轮):路径前缀(/ 或 . / ..)接变量展开槽可补全 /find 或 /find.exe
        const hasPathPrefix = lastSlashPart >= 0 || lowerParts[0] === '.' || lowerParts[0] === '..';
        const lastBasePart = baseParts[baseParts.length - 1];
        const canPathExpandToFind = itemHasExp && hasPathPrefix && lowerParts.length >= 2
          && (
            lastBasePart === ''
            || partsCanEndWithFind(['', lastBasePart], 1, 'find')
            || partsCanEndWithFind(['', lastBasePart], 1, 'find.exe')
          );
        if (
          baseSkeleton.endsWith('find')
          || (itemHasExp && (
            baseSkeleton === ''
            || partsCanEndWithFind(baseParts, 1, 'find')
            || partsCanEndWithFind(baseParts, baseParts[0] === '' ? 1 : 2, 'find.exe')
          ))
          || canPathExpandToFind
        ) {
          sawFindItem = true;
        }
      } else if (FIND_DELETE_FLAGS.has(low) || itemHasExp) {
        return true;
      }
    }
    return false;
  };

  const handleDollar = (top, i, allowQuoteForms) => {
    if (dollarOpen.has(i)) {
      const entry = dollarOpen.get(i);
      if (entry.closePos > entry.openPos && entry.closePos < top.closePos) {
        const isSub = entry.kind === '(';
        markExpandSlot(top, isSub);
        if (isSub) {
          top.hadSub = true;
          top.wordSubCount += 1;
          const innerSub = cmd.slice(entry.openPos + 1, entry.closePos);
          if (top.quote !== '"' && innerSub.trim().length > 0) top.wordHasUnquotedSubExp = true;
          if (!isSafeReadOnlyPathSub(innerSub, isCleanSingleFind(top))) {
            top.wordSafePathSub = false;
          }
          if (top.quote === '"') top.dquoteRawLit += '$(:)';
        }
        const child = createExpandFrame(entry.closePos, entry.kind);
        if (entry.kind === '{') {
          child.inDquote = top.quote === '"' || top.inDquote;
          if (top.quote !== '"') top.wordHasUnquotedAnyExp = true;
          const innerLen = entry.closePos - entry.openPos - 1;
          // 致命 1(十三/十四轮):剥离 \<LF> 续行后判 ${@} / ${a[@]} / ${!...} 间接展开,无视双引号置 hadMultiWord + wordHasUnquotedSubExp
          const braceBody = cmd.slice(entry.openPos + 1, entry.closePos).replace(/\\\n/g, '');
          const isMultiWordBrace = !braceBody.startsWith('#')
            && (braceBody.startsWith('!') || /^@(?=$|[^A-Za-z0-9_])/.test(braceBody) || /\[@\]/.test(braceBody));
          if (isMultiWordBrace) {
            top.hadMultiWord = true;
            top.wordHasUnquotedSubExp = true;
            top.wordSafePathSub = false;
            child.hadSub = true;
            child.hadMultiWord = true;
          } else if (innerLen > 128 || !PURE_BRACE_VAR_RE.test(braceBody)) {
            child.hadSub = true;
          }
        }
        stack.push(child);
        return entry.openPos + 1;
      }
    }
    const j = skipLineContinuations(cmd, i + 1);
    if (allowQuoteForms && cmd[j] === "'") {
      const end = closeQuoted(cmd, j + 1, "'");
      if (end >= 0 && end < top.closePos) {
        top.quoteSegCount += 1;
        const decoded = decodeAnsiCQuoted(cmd, j + 1, end);
        appendExpandChar(top, decoded);
        top.inWord = true;
        // F1 + 建议 2:对 $'...' 解码后的正文执行同等隔离递归(超深含 find 保守返回 true)
        if (recurseFind(decoded, depth, budget)) {
          return -1;
        }
        return end + 1;
      }
      return j + 1;
    }
    if (allowQuoteForms && cmd[j] === '"') {
      const closeIdx = dquoteOpen.get(j);
      if (closeIdx !== undefined && closeIdx < top.closePos) {
        top.quote = '"';
        top.quoteStart = j;
        top.dquoteRawLit = '';
        top.dquoteHasOtherLit = false;
        top.quoteSegCount += 1;
        top.inWord = true;
        return j + 1;
      }
      return j + 1;
    }
    if (j < top.closePos && /[A-Za-z_]/.test(cmd[j])) {
      let k = j + 1;
      while (k < top.closePos && /[A-Za-z0-9_]/.test(cmd[k])) k += 1;
      if (top.quote !== '"') top.wordHasUnquotedAnyExp = true;
      markExpandSlot(top, false);
      return k;
    }
    if (j < top.closePos && /^[@*#?$!0-9-]$/.test(cmd[j])) {
      if (cmd[j] === '@') {
        // 致命 1(十三/十四轮):"$@" 无视双引号包裹展开为多词并向上穿透
        top.hadMultiWord = true;
        top.wordHasUnquotedSubExp = true;
        top.wordSafePathSub = false;
        markExpandSlot(top, true);
      } else {
        if (top.quote !== '"') top.wordHasUnquotedAnyExp = true;
        markExpandSlot(top, false);
      }
      return j + 1;
    }
    appendExpandChar(top, '$');
    if (top.quote === '"') { top.dquoteRawLit += '$'; top.dquoteHasOtherLit = true; }
    else top.hasUnquotedInWord = true;
    return i + 1;
  };

  for (let i = 0; i < n;) {
    let popped = false;
    while (stack.length > 1 && i >= stack[stack.length - 1].closePos) {
      const closed = stack.pop();
      if (endExpandedWord(closed, depth, budget)) return true;
      const parent = stack[stack.length - 1];
      if (closed.hadMultiWord && (closed.kind === '{' || closed.kind === '((' || closed.kind === '[')) {
        // 致命 1(十四轮):内层 $@ / ${@} / ${a[@]} / ${!...} 弹栈无视 parent.quote === '"' 一律穿透传播
        parent.hadMultiWord = true;
        parent.wordHasUnquotedSubExp = true;
        parent.wordSafePathSub = false;
      }
      if (closed.hadSub && (closed.kind === '{' || closed.kind === '((' || closed.kind === '[')) {
        parent.hasSubExp = true;
        parent.hadSub = true;
        if (parent.quote !== '"') parent.wordHasUnquotedSubExp = true;
        parent.wordSubCount += 1;
        parent.wordSafePathSub = false;
        parent.wordJoined += '$(:)';
        if (parent.quote === '"') parent.dquoteRawLit += '$(:)';
      }
      if (i === closed.closePos) { i += 1; popped = true; break; }
    }
    if (popped) continue;

    const top = stack[stack.length - 1];
    const c = cmd[i];

    if (top.quote === "'") {
      if (c === "'") {
        top.quote = null;
        const body = cmd.slice(top.quoteStart + 1, i);
        if (recurseFind(body, depth, budget)) return true;
        i += 1;
        continue;
      }
      appendExpandChar(top, c);
      i += 1;
      continue;
    }

    if (top.quote === '"') {
      if (c === '\\') {
        if (cmd[i + 1] === '\n') { i += 2; continue; }
        if (i + 1 < top.closePos) {
          const nx = cmd[i + 1];
          if (nx === '"' || nx === '\\' || nx === '$' || nx === '`') {
            appendExpandChar(top, nx);
            top.dquoteRawLit += nx;
          } else {
            appendExpandChar(top, '\\');
            appendExpandChar(top, nx);
            top.dquoteRawLit += '\\' + nx;
          }
          top.dquoteHasOtherLit = true;
          i += 2;
          continue;
        }
        appendExpandChar(top, '\\');
        top.dquoteRawLit += '\\';
        top.dquoteHasOtherLit = true;
        i += 1;
        continue;
      }
      if (c === '$') {
        const nextI = handleDollar(top, i, false);
        if (nextI < 0) return true;
        i = nextI;
        continue;
      }
      if (c === '`' && btOpen.has(i)) {
        const btClose = btOpen.get(i);
        if (btClose > i && btClose < top.closePos) {
          markExpandSlot(top, true);
          top.hadSub = true;
          top.wordSubCount += 1;
          top.dquoteRawLit += '$(:)';
          const rawBt = cmd.slice(i + 1, btClose);
          const unescaped = rawBt.replace(/\\(\n|[`\\$"])/g, (_, g) => (g === '\n' ? '' : g));
          if (!isSafeReadOnlyPathSub(unescaped, isCleanSingleFind(top))) top.wordSafePathSub = false;
          if (recurseFind(unescaped, depth, budget)) return true;
          i = btClose + 1;
          continue;
        }
      }
      if (c === '"') {
        top.quote = null;
        // F1 + 建议 2:双引号闭合仅对剔除已扫内嵌展开后的字面体 dquoteRawLit 递归,根除 O(n^4) 爆炸
        if (top.dquoteHasOtherLit && recurseFind(top.dquoteRawLit, depth, budget)) {
          return true;
        }
        top.dquoteRawLit = '';
        top.dquoteHasOtherLit = false;
        i += 1;
        continue;
      }
      appendExpandChar(top, c);
      top.dquoteRawLit += c;
      top.dquoteHasOtherLit = true;
      i += 1;
      continue;
    }

    // 未引号上下文:root / paren / innerParen 同步 heredoc 跳过与隔离递归(F1 + I3 + I4)
    if ((top.kind === 'root' || top.kind === '(') && c === '\n' && heredocSkips.has(i)) {
      const skipTo = heredocSkips.get(i);
      if (skipTo <= top.closePos) {
        if (endExpandedWord(top, depth, budget)) return true;
        resetExpandCommand(top);
        const bodies = heredocBodies.get(i);
        for (let b = 0; b < bodies.length; b += 1) {
          const body = cmd.slice(bodies[b][0], bodies[b][1]);
          if (recurseFind(body, depth, budget)) return true;
        }
        i = skipTo;
        continue;
      }
    }

    if (c === '#' && !top.inWord && (top.kind === 'root' || top.kind === '(')) {
      const nl = cmd.indexOf('\n', i);
      i = nl < 0 ? top.closePos : Math.min(nl, top.closePos);
      continue;
    }

    if (c === '\\') {
      if (cmd[i + 1] === '\n') { i += 2; continue; }
      if (i + 1 < top.closePos) {
        appendExpandChar(top, cmd[i + 1]);
        top.hasUnquotedInWord = true;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (c === "'") {
      const closeIdx = squoteOpen.get(i);
      if (closeIdx !== undefined && closeIdx < top.closePos) {
        top.quote = "'";
        top.quoteStart = i;
        top.quoteSegCount += 1;
        top.inWord = true;
      }
      i += 1;
      continue;
    }

    if (c === '"') {
      const closeIdx = dquoteOpen.get(i);
      if (closeIdx !== undefined && closeIdx < top.closePos) {
        top.quote = '"';
        top.quoteStart = i;
        top.dquoteRawLit = '';
        top.dquoteHasOtherLit = false;
        top.quoteSegCount += 1;
        top.inWord = true;
      }
      i += 1;
      continue;
    }

    if (c === '$') {
      const nextI = handleDollar(top, i, !top.inDquote);
      if (nextI < 0) return true;
      i = nextI;
      continue;
    }

    if (c === '`' && btOpen.has(i)) {
      const btClose = btOpen.get(i);
      if (btClose > i && btClose < top.closePos) {
        markExpandSlot(top, true);
        top.hadSub = true;
        top.wordSubCount += 1;
        const rawBt = cmd.slice(i + 1, btClose);
        const unescaped = rawBt.replace(/\\(\n|[`\\$])/g, (_, g) => (g === '\n' ? '' : g));
        if (unescaped.trim().length > 0) top.wordHasUnquotedSubExp = true;
        if (!isSafeReadOnlyPathSub(unescaped, isCleanSingleFind(top))) top.wordSafePathSub = false;
        if (recurseFind(unescaped, depth, budget)) return true;
        i = btClose + 1;
        continue;
      }
    }

    if (c === '{' && (top.sawFind || top.sawCmdPosSubExp || top.atCmdStart) && hasUnquotedBraceExpansion(top, i, top.closePos)) {
      if (top.sawFind || top.sawCmdPosSubExp) return true;
      if (top.atCmdStart) {
        if (isBraceListDangerousFind(i, top.closePos)) return true;
        top.sawCmdPosSubExp = true;
      }
    }

    if (FIND_WORD_BREAKS.has(c)) {
      if (endExpandedWord(top, depth, budget)) return true;
      if (FIND_PASS3_CMD_RESETS.has(c)) resetExpandCommand(top);
      i += 1;
      continue;
    }

    appendExpandChar(top, c);
    top.hasUnquotedInWord = true;
    i += 1;
  }

  while (stack.length > 0) {
    if (endExpandedWord(stack.pop(), depth, budget)) return true;
  }
  return false;
}

function bashFindExec(cmd) {
  return bashFindExecPass(cmd, false)
    || bashFindExecPass(cmd, true)
    || bashFindExecExpanded(cmd, 0, { left: FIND_EXPAND_BUDGET });
}
// PowerShell 工具(仅 Windows;输入字段没取到样本):命令里出现删除类 cmdlet 或别名即算。
export const PS_DELETE = /(?:^|[^\w-])(?:remove-item|ri|rm|rmdir|del|erase|rd)(?![\w-])/i;
// 9.10 第 31 条 b 项:PowerShell 按不分大小写的序数比较认命令名时,无点 i(U+0131)、长 s(U+017F)分别等同于 I、S
// (Unicode 里大写落到 ASCII 字母的非 ASCII 字符只有这两个;Windows 上未实测,发版前兼容审查实测),Remove-Item 的 I 写成无点 i、erase 的 s 写成长 s 时按原文认不出。
// 判定删除动词前先把这两个字母折成 i、s,只用于判定,交给命令行的命令不变。本文件里判删除动词的地方都经这里:
// 白名单第④条(psCommandWhitelisted)、isConfirmCommand、isHookConfirmCommand,r241 的 isNarrowConfirmCommand、isDangerousCommand。字符用字符码写,不在源码里放。
const PS_DOTLESS_I = String.fromCharCode(0x131);
const PS_LONG_S = String.fromCharCode(0x17f);
function psFold(text) {
  return text.split(PS_DOTLESS_I).join('i').split(PS_LONG_S).join('s');
}
// r241 + r254(F5 + R3 + R15):PowerShell 删除动词只留这一份定义(方案 3.D):折叠之后认删除 cmdlet 与别名(PS_DELETE),
// 另通过无回溯线性扫描 psDeleteMethod 认 .NET 删除方法调用 .Delete( / ::Delete( / .Delete.Invoke((允许空白、换行、行/块注释、引号成员名与含 $( 的动态双引号成员调用)。
// 致命 3(十二轮):下标级 skipMemo + 单调注释缓存 + skipBudget,保证任何 16 KB 输入严格线性 O(n)。
function psSkipWsAndBlockComments(s, pos, state, allowLeadingHash = true) {
  const n = s.length;
  if (pos >= n) return n;
  const memo = state ? (allowLeadingHash ? state.skipMemoHash : state.skipMemoNoHash) : null;
  if (memo && memo[pos] !== -3) return memo[pos];
  let k = pos;
  let canHash = allowLeadingHash;
  const visitedHash = [];
  while (k < n) {
    if (canHash && state && state.skipMemoHash[k] !== -3) {
      k = state.skipMemoHash[k];
      break;
    }
    if (state) {
      state.skipBudget -= 1;
      if (state.skipBudget < 0) return -2;
    }
    const ch = s[k];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (canHash) visitedHash.push(k);
      k += 1;
      canHash = true;
      continue;
    }
    // 致命 5(八轮):跳过 PowerShell 反引号续行(`\r\n / `\n / `\r)
    if (ch === '`') {
      if (s[k + 1] === '\r' && s[k + 2] === '\n') {
        if (canHash) visitedHash.push(k);
        k += 3;
        canHash = true;
        continue;
      }
      if (s[k + 1] === '\n' || s[k + 1] === '\r') {
        if (canHash) visitedHash.push(k);
        k += 2;
        canHash = true;
        continue;
      }
      break;
    }
    if (ch === '<' && s[k + 1] === '#') {
      if (canHash) visitedHash.push(k);
      if (state && state.noBlockClose) { k = -1; break; }
      let end = -1;
      if (state && k + 2 >= state.lastBlockSearchPos && k + 2 <= state.lastBlockClosePos) {
        end = state.lastBlockClosePos;
      } else {
        end = s.indexOf('#>', k + 2);
        if (end < 0) {
          if (state) state.noBlockClose = true;
          k = -1;
          break;
        }
        if (state) {
          state.lastBlockSearchPos = k + 2;
          state.lastBlockClosePos = end;
        }
      }
      k = end + 2;
      canHash = true;
      continue;
    }
    if (ch === '#' && canHash) {
      visitedHash.push(k);
      if (state && k >= state.lastLineSearchPos && k <= state.lastLineEndPos) {
        k = state.lastLineEndPos;
      } else {
        const lineStart = k;
        k += 1;
        while (k < n && s[k] !== '\n' && s[k] !== '\r') {
          if (state) {
            state.skipBudget -= 1;
            if (state.skipBudget < 0) return -2;
          }
          k += 1;
        }
        if (state) {
          state.lastLineSearchPos = lineStart;
          state.lastLineEndPos = k;
        }
      }
      continue;
    }
    break;
  }
  if (memo) memo[pos] = k;
  if (state) {
    for (let v = 0; v < visitedHash.length; v += 1) {
      state.skipMemoHash[visitedHash[v]] = k;
    }
  }
  return k;
}
function psLastIndexOfAny(s, chars) {
  for (let k = s.length - 1; k >= 0; k -= 1) {
    if (chars.includes(s[k])) return k;
  }
  return -1;
}
// 致命 4(五轮) + 建议 1(十四轮):解码 PowerShell 双引号内反引号转义(含 PS 7 `u{H...},有界最多前瞻 7 字节定位 '}').
function psDecodeBacktickAt(s, k) {
  const n = s.length;
  if (k + 1 >= n) return null;
  if (s[k + 1] === 'u' && s[k + 2] === '{') {
    const limit = Math.min(n, k + 10);
    let close = -1;
    for (let q = k + 3; q < limit; q += 1) {
      if (s[q] === '}') { close = q; break; }
    }
    if (close > k + 3) {
      const hex = s.slice(k + 3, close);
      if (/^[0-9A-Fa-f]+$/.test(hex)) {
        const cp = parseInt(hex, 16);
        if (cp <= 0x10ffff) return { ch: String.fromCodePoint(cp), next: close + 1 };
      }
    }
  }
  return { ch: s[k + 1], next: k + 2 };
}
// 致命 3(十三轮):PowerShell 简单变量名字符集(含十进制数字与非 ASCII Unicode 字符)
const PS_SIMPLE_VAR_CHAR = /[A-Za-z0-9_\u0080-\uFFFF]/;
// 致命 3(十六/十七/十八轮):懒计算全串最后一个满足 ')' 后(经空白/块注释/行注释)紧跟 '(' 或 '.'(且后方存在 '(') 的下标,O(n) 且全串至多算 1 次。
function psGetLastCloseThenOpenParen(s, state) {
  if (state.lastCloseThenOpenParen !== -3) return state.lastCloseThenOpenParen;
  let last = -1;
  const n = s.length;
  for (let p = 0; p < n; p += 1) {
    if (s[p] !== ')') continue;
    const nx = psSkipWsAndBlockComments(s, p + 1, state, true);
    if (nx === -2) { state.lastCloseThenOpenParen = -2; return -2; }
    if (nx >= 0 && nx < n && (s[nx] === '(' || (s[nx] === '.' && state.lastOpenParen > nx))) last = p;
  }
  state.lastCloseThenOpenParen = last;
  return last;
}
// 致命 3(十六/十七/十八轮):轻量跳过 .(expr) 括号成员名表达式(感知单/双引号并接入 skipBudget),
// 遇 <# / # / ` / @' / @" 或双引号内 $( 返回 -3(由调用处结合后方是否存在 '(' fail-closed),返回闭合 ')' 下标或 -1 / -2 / -3。
function psCloseMemberParen(s, openPos, state) {
  const n = s.length;
  let depth = 1;
  let k = openPos + 1;
  while (k < n) {
    if (state) {
      state.skipBudget -= 1;
      if (state.skipBudget < 0) return -2;
    }
    const ch = s[k];
    if (ch === '#' || ch === '`' || (ch === '<' && s[k + 1] === '#')) return -3;
    if (ch === '@' && (PS_SINGLE_QUOTES.includes(s[k + 1]) || PS_DOUBLE_QUOTES.includes(s[k + 1]))) return -3;
    if (PS_SINGLE_QUOTES.includes(ch)) {
      k += 1;
      while (k < n) {
        if (state) { state.skipBudget -= 1; if (state.skipBudget < 0) return -2; }
        if (PS_SINGLE_QUOTES.includes(s[k])) {
          if (k + 1 < n && PS_SINGLE_QUOTES.includes(s[k + 1])) { k += 2; continue; }
          k += 1;
          break;
        }
        k += 1;
      }
      continue;
    }
    if (PS_DOUBLE_QUOTES.includes(ch)) {
      k += 1;
      while (k < n) {
        if (state) { state.skipBudget -= 1; if (state.skipBudget < 0) return -2; }
        if (s[k] === '`') { k += 2; continue; }
        if (s[k] === '$' && s[k + 1] === '(') return -3;
        if (PS_DOUBLE_QUOTES.includes(s[k])) {
          if (k + 1 < n && PS_DOUBLE_QUOTES.includes(s[k + 1])) { k += 2; continue; }
          k += 1;
          break;
        }
        k += 1;
      }
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return k;
    }
    k += 1;
  }
  return -1;
}
function psMatchMemberWord(s, pos, expected, state, isStatic = false) {
  const n = s.length;
  if (pos >= n) return -1;
  const ch = s[pos];
  // 致命 3(十六/十七轮):覆盖 ::('De'+'lete')() / .('De'+'lete')() / .Delete.('In'+'voke')() 与含注释/子表达式的动态括号成员调用
  if (ch === '(') {
    if (isStatic) return (state && state.lastOpenParen > pos) ? -2 : -1;
    const close = psCloseMemberParen(s, pos, state);
    if (close === -2) return -2;
    if (close === -3) return (state && state.lastOpenParen > pos) ? -2 : -1;
    return close >= 0 ? close + 1 : -1;
  }
  // 致命 3(十六轮):覆盖 ::$(...)() / .$(...)() / ::$m() / .$m() / .${m}() 非双引号动态成员调用
  if (ch === '$') {
    if (s[pos + 1] === '(') {
      if (!state || state.lastOpenParen <= pos + 1) return -1;
      if (isStatic) return -2;
      const lastCall = psGetLastCloseThenOpenParen(s, state);
      if (lastCall === -2) return -2;
      return lastCall >= pos + 2 ? -2 : -1;
    }
    if (s[pos + 1] === '{') {
      if (state && state.noBraceClose) return -1;
      let close = -1;
      for (let q = pos + 2; q < n; q += 1) {
        if (state) {
          state.skipBudget -= 1;
          if (state.skipBudget < 0) return -2;
        }
        if (s[q] === '`') { q += 1; continue; }
        if (s[q] === '}') { close = q; break; }
      }
      if (close < 0) {
        if (state) state.noBraceClose = true;
        return -1;
      }
      return close + 1;
    }
    if (pos + 1 < n && (s[pos + 1] === '$' || s[pos + 1] === '^' || s[pos + 1] === '?')) {
      return pos + 2;
    }
    if (pos + 1 < n && PS_SIMPLE_VAR_CHAR.test(s[pos + 1])) {
      let q = pos + 2;
      while (q < n && PS_SIMPLE_VAR_CHAR.test(s[q])) {
        if (state) {
          state.skipBudget -= 1;
          if (state.skipBudget < 0) return -2;
        }
        q += 1;
      }
      if (q + 1 < n && s[q] === ':' && PS_SIMPLE_VAR_CHAR.test(s[q + 1])) {
        q += 2;
        while (q < n && PS_SIMPLE_VAR_CHAR.test(s[q])) {
          if (state) {
            state.skipBudget -= 1;
            if (state.skipBudget < 0) return -2;
          }
          q += 1;
        }
      }
      return q;
    }
    return -1;
  }
  if (PS_SINGLE_QUOTES.includes(ch)) {
    const end = pos + 1 + expected.length;
    if (end >= n) return -1;
    if (s.slice(pos + 1, end).toLowerCase() === expected && PS_SINGLE_QUOTES.includes(s[end])) return end + 1;
    return -1;
  }
  if (PS_DOUBLE_QUOTES.includes(ch)) {
    if (state && pos >= state.lastDquote) return -1;
    const parts = [''];
    let hadVarInterp = false;
    let staticLen = 0;
    let k = pos + 1;
    while (k < n) {
      if (state) {
        state.skipBudget -= 1;
        if (state.skipBudget < 0) return -2;
      }
      if (s[k] === '`') {
        const dec = psDecodeBacktickAt(s, k);
        if (!dec) return -1;
        const foldedCh = psFold(dec.ch);
        if (!PS_SIMPLE_VAR_CHAR.test(foldedCh)) return -1;
        staticLen += foldedCh.length;
        if (staticLen > expected.length) return -1;
        parts[parts.length - 1] += foldedCh;
        k = dec.next;
        continue;
      }
      if (s[k] === '$') {
        if (s[k + 1] === '{') {
          if (state && state.noBraceClose) return -1;
          let close = -1;
          for (let q = k + 2; q < n; q += 1) {
            // 重要 1(九轮):${...} 扫描接入 skipBudget,根除 . "${$( 构造超预算退化
            if (state) {
              state.skipBudget -= 1;
              if (state.skipBudget < 0) return -2;
            }
            if (s[q] === '`') { q += 1; continue; }
            if (s[q] === '}') { close = q; break; }
          }
          if (close < 0) {
            if (state) state.noBraceClose = true;
            return -1;
          }
          hadVarInterp = true;
          if (parts.length === 1 || parts[parts.length - 1] !== '') parts.push('');
          k = close + 1;
          continue;
        }
        if (s[k + 1] === '(') {
          // 致命 3(十五轮):合法成员名前缀后出现 $( 且后续存在调用括号 '(' 直接保守判危险,废除 psSkipParenExpr
          if (state && state.lastOpenParen > k + 1) return -2;
          return -1;
        }
        if (k + 1 < n && (s[k + 1] === '$' || s[k + 1] === '^' || s[k + 1] === '?')) {
          // 致命 2(十二轮):支持自动变量 $$ / $^ / $? 插值
          hadVarInterp = true;
          if (parts.length === 1 || parts[parts.length - 1] !== '') parts.push('');
          k += 2;
          continue;
        }
        if (k + 1 < n && PS_SIMPLE_VAR_CHAR.test(s[k + 1])) {
          let q = k + 2;
          while (q < n && PS_SIMPLE_VAR_CHAR.test(s[q])) {
            if (state) {
              state.skipBudget -= 1;
              if (state.skipBudget < 0) return -2;
            }
            q += 1;
          }
          // 致命 4(七轮) + 致命 3(十三轮) + 建议 2(十四轮):支持作用域限定与数字/Unicode 变量插值并接入 skipBudget
          if (q + 1 < n && s[q] === ':' && PS_SIMPLE_VAR_CHAR.test(s[q + 1])) {
            q += 2;
            while (q < n && PS_SIMPLE_VAR_CHAR.test(s[q])) {
              if (state) {
                state.skipBudget -= 1;
                if (state.skipBudget < 0) return -2;
              }
              q += 1;
            }
          }
          hadVarInterp = true;
          if (parts.length === 1 || parts[parts.length - 1] !== '') parts.push('');
          k = q;
          continue;
        }
        return -1;
      }
      if (PS_DOUBLE_QUOTES.includes(s[k])) {
        const lowerParts = parts.map((p) => p.toLowerCase());
        const joined = lowerParts.join('');
        let matched = false;
        if (!hadVarInterp) matched = joined === expected;
        else if (joined.length === 0 || joined === expected) matched = true;
        else if (joined.length <= expected.length && partsMatchExact(lowerParts, expected)) {
          matched = true;
        }
        return matched ? k + 1 : -1;
      }
      if (!PS_SIMPLE_VAR_CHAR.test(s[k])) return -1;
      staticLen += 1;
      if (staticLen > expected.length) return -1;
      parts[parts.length - 1] += s[k];
      k += 1;
    }
    return -1;
  }
  const end = pos + expected.length;
  if (end > n || s.slice(pos, end).toLowerCase() !== expected) return -1;
  if (end < n && /[\w-]/.test(s[end])) return -1;
  return end;
}
// 致命 3 + 致命 4(十二轮) + 致命 3(十五轮):保守线性扫描——外层永不跳过注释/引号,
// 每遇 '.' / '::' 仅作严格线性 O(n) 记忆化前瞻,含 $( 的动态双引号成员调用直接判危险。
function psDeleteMethod(folded) {
  const n = folded.length;
  const skipMemoHash = new Int32Array(n + 1);
  const skipMemoNoHash = new Int32Array(n + 1);
  skipMemoHash.fill(-3);
  skipMemoNoHash.fill(-3);
  // 致命 5a(十三轮):同一 afterComment/afterDot 下标至多尝试 1 次 psMatchMemberWord,彻底根除重复成员匹配 DoS
  const triedDeleteAt = new Uint8Array(n + 1);
  const triedInvokeAt = new Uint8Array(n + 1);
  const state = {
    noBlockClose: false,
    lastBlockSearchPos: n,
    lastBlockClosePos: -1,
    lastLineSearchPos: n,
    lastLineEndPos: -1,
    skipMemoHash,
    skipMemoNoHash,
    noBraceClose: false,
    lastDquote: psLastIndexOfAny(folded, PS_DOUBLE_QUOTES),
    lastOpenParen: folded.lastIndexOf('('),
    lastCloseThenOpenParen: -3,
    skipBudget: n * 4 + 256,
  };
  for (let i = 0; i < n; i += 1) {
    const ch = folded[i];
    let pos = -1;
    let isStatic = false;
    if (ch === '.') {
      pos = i + 1;
    } else if (ch === ':' && folded[i + 1] === ':') {
      pos = i + 2;
      isStatic = true;
      i += 1;
    } else {
      continue;
    }
    const afterComment = psSkipWsAndBlockComments(folded, pos, state, true);
    if (afterComment === -2) return true;
    if (afterComment < 0) continue;
    if (triedDeleteAt[afterComment]) continue;
    triedDeleteAt[afterComment] = 1;
    pos = psMatchMemberWord(folded, afterComment, 'delete', state, isStatic);
    if (pos === -2) return true;
    if (pos < 0) continue;
    const delEndCh = folded[pos - 1];
    const allowHashAfterDel = folded[afterComment] === '$' || delEndCh === ')' || delEndCh === '}' || PS_SINGLE_QUOTES.includes(delEndCh) || PS_DOUBLE_QUOTES.includes(delEndCh);
    const afterDel = psSkipWsAndBlockComments(folded, pos, state, allowHashAfterDel);
    if (afterDel === -2) return true;
    if (afterDel < 0) continue;
    if (afterDel < n && folded[afterDel] === '(') return true;
    if (afterDel < n && folded[afterDel] === '.') {
      const afterDot = psSkipWsAndBlockComments(folded, afterDel + 1, state, true);
      if (afterDot === -2) return true;
      if (afterDot < 0) continue;
      if (triedInvokeAt[afterDot]) continue;
      triedInvokeAt[afterDot] = 1;
      const invEnd = psMatchMemberWord(folded, afterDot, 'invoke', state, false);
      if (invEnd === -2) return true;
      if (invEnd < 0) continue;
      const invEndCh = folded[invEnd - 1];
      const allowHashAfterInv = folded[afterDot] === '$' || invEndCh === ')' || invEndCh === '}' || PS_SINGLE_QUOTES.includes(invEndCh) || PS_DOUBLE_QUOTES.includes(invEndCh);
      const afterInv = psSkipWsAndBlockComments(folded, invEnd, state, allowHashAfterInv);
      if (afterInv === -2) return true;
      if (afterInv < 0) continue;
      if (afterInv < n && folded[afterInv] === '(') return true;
    }
  }
  return false;
}
function psDeleteVerb(text) {
  const folded = psFold(text);
  return PS_DELETE.test(folded) || psDeleteMethod(folded);
}
// PowerShell 认不准(9.10 第 20b 条,仅 Windows;Windows 上未实测,发版前兼容审查实测):命令行在「接受编辑」档按语法树取规范化后的命令名
// 判放行,反引号转义(r`m、Re`move-Item)、& 调用运算符(& 'rm' a、& $cmd)、. 点调用(. rm a、.("rm") a)都能让命令名与原文不同,
// 上面按原文认删除动词的正则认不出 → 含这些写法一律询问。& 不算调用运算符的写法:&&(连写)与 >&(2>&1 这类重定向);. 只认语句开头、
// 后面跟空白、引号、$、括号、花括号、& 或 @ 的(.\x.ps1、./x、..\x 是路径,不算)。不用后行断言:前端也解析这个模块,老 WebKit 不支持。
// 第 20b 条追加:点调用前面认的位置补上 = , \r } ) || 与 return / throw(大小写不限),. 后面跟的字符一并认 Unicode 引号。
// PowerShell 把 U+2018/U+2019/U+201A/U+201B 当单引号、U+201C/U+201D/U+201E 当双引号(用字符码写,不在源码里放这几个字符)。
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
// 要么首尾是同一种 ASCII 引号、中间只有普通字符和空格(收尾引号后面只能是空白或结尾);③ 第一个词不是 .,且只由 ASCII 字母、数字与
// _ - . : \ / 组成(第 30 条 c 项,引号整词看去掉引号后的文本:防 U+0131 无点 i 这类非 ASCII 字母被大小写折叠成 ASCII,删除动词又认不出);
// ④ 去掉引号后的文本不命中删除动词(PS_DELETE,带模块名也算;先折无点 i、长 s,见 psDeleteVerb)。代价:管道、重定向、变量、多条语句、-Path:'x' 这类写法比原生多问。
const PS_FORBIDDEN = new RegExp(`[\\p{Cc};|&(){}\\[\\]<>@$#%\`${PS_SINGLE_QUOTES.slice(1)}${PS_DOUBLE_QUOTES.slice(1)}]|(?!-)\\p{Pd}`, 'u');
const PS_PLAIN_WORD = /^[\p{L}\p{N}_\-.:\\\/,=*?~+]+$/u;
const PS_QUOTED_BODY = /^[\p{L}\p{N}_\-.:\\\/,=*?~+ ]*$/u;
// r254(R225-6):PowerShell 嵌套 shell 与动态执行入口统一集合(小写、无后缀),供 psCommandWhitelisted 与 psNarrowCommandUnclear 共用。
const PS_NESTED_SHELL_COMMANDS = new Set([
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'ash', 'csh', 'tcsh', 'fish', 'wsl', 'wslg', 'git-bash', 'busybox',
  'cmd', 'powershell', 'pwsh', 'powershell_ise', 'wscript', 'cscript', 'mshta',
  'conhost', 'forfiles', 'wt', 'wmic', 'rundll32', 'regsvr32', 'pcalua', 'msiexec', 'scriptrunner',
  'iex', 'invoke-expression', 'icm', 'invoke-command', 'saps', 'start', 'start-process',
  'sajb', 'start-job', 'start-threadjob',
  'invoke-cimmethod', 'icim', 'invoke-wmimethod', 'iwmi', 'enter-pssession', 'etsn',
  'invoke-item', 'ii', 'add-type',
  'set-alias', 'sal', 'new-alias', 'nal',
  'new-psdrive', 'ndr', 'mount', 'import-alias', 'ipal',
]);

function normalizePsFirstWord(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (s.length >= 2 && ((s[0] === "'" && s[s.length - 1] === "'") || (s[0] === '"' && s[s.length - 1] === '"'))) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return '';
  s = psFold(s).toLowerCase();
  const sep = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'), s.lastIndexOf(':'));
  if (sep >= 0) s = s.slice(sep + 1);
  s = s.replace(/\.+$/, '').replace(/\.(?:exe|cmd|bat|com|ps1)$/, '').replace(/\.+$/, '');
  return s;
}

function isPsNestedShell(raw) {
  return PS_NESTED_SHELL_COMMANDS.has(normalizePsFirstWord(raw));
}

// 致命 4(四轮) + 致命 3(十四轮):拦截 Function: / Alias: provider 路径(含独立驱动器、模块限定路径、$alias: / ${alias:} / $function: / ${function:} 变量驱动器与 Unicode 折叠)。
const PS_PROVIDER_INJECT_RE = /(?:^|[:\\/${])(?:function|alias):/i;
function psUnescapeDouble(s) {
  if (!s.includes('`')) return s;
  let out = '';
  for (let k = 0; k < s.length;) {
    if (s[k] === '`') {
      const dec = psDecodeBacktickAt(s, k);
      if (dec) { out += dec.ch; k = dec.next; continue; }
    }
    out += s[k];
    k += 1;
  }
  return out;
}
function hasPsProviderInject(text, isDoubleQuoted = false) {
  const raw = isDoubleQuoted ? psUnescapeDouble(text) : text;
  return PS_PROVIDER_INJECT_RE.test(psFold(raw));
}

const PS_FIRST_WORD = /^[A-Za-z0-9_.:\\\/-]+$/; // 第 30 条 c 项:第一个词只认 ASCII 字母、数字与 _ - . : \ /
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
      if (hasPsProviderInject(body, c === '"')) return false;
      words.push(body); i = j + 1; continue;
    }
    let j = i;
    while (j < cmd.length && cmd[j] !== ' ') j += 1;
    const w = cmd.slice(i, j);
    if (!PS_PLAIN_WORD.test(w)) return false;
    if (hasPsProviderInject(w, false)) return false;
    words.push(w); i = j;
  }
  if (words[0] === '.') return false;
  if (words.length && (!PS_FIRST_WORD.test(words[0]) || isPsNestedShell(words[0]))) return false;
  return !psDeleteVerb(words.join(' '));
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

// 命令超过 16 KB 不做正则判断,一律按需要确认处理(正则代价有界,也防超长命令把要害藏在后面)。r241 安全复审重要 1 从 64 KB 降到 16 KB:
// 构造输入里仍有随长度平方增长的写法(如「A=( 」重复,赋值的值里含命令起点字符),上限降到四分之一,最坏耗时降到约十六分之一。
export const CONFIRM_COMMAND_MAX_BYTES = 16 * 1024;
function overLimit(s) {
  if (s.length > CONFIRM_COMMAND_MAX_BYTES) return true;
  if (s.length * 3 <= CONFIRM_COMMAND_MAX_BYTES) return false; // UTF-8 每个 UTF-16 单元至多 3 字节
  return new TextEncoder().encode(s).length > CONFIRM_COMMAND_MAX_BYTES;
}
const COMMAND_TOOLS = new Set(['Bash', 'PowerShell']);

/**
 * r241:判定用的 Bash 命令文本。整条命令是标准的多行提交说明写法(canonicalHeredocText)时,把 "$(cat <<'D' … )" 整段换成占位双引号串,
 * 否则原样返回。只用于判定,交给命令行的命令不变。标准写法的占位替换只在这一处:执行前检查判据、卡片强制确认、窄判据、
 * 危险命令判断都经这里(第三方「自动」档执行前检查的危险判断对原文判,见 isDangerousCommand 的 original)。
 * 签名:confirmText(cmd: string) => string。
 */
export function confirmText(cmd) {
  return canonicalHeredocText(cmd) ?? cmd;
}

/**
 * 「接受编辑」档弹卡时是否强制确认:删除闭集、整份危险命令清单、命令词认不准、超长或形态未知(command 不是字符串)的命令。
 * r241:Bash 对 confirmText 判(标准提交写法不因正文与 heredoc 被判强制确认,卡上恢复「始终允许」);
 * 第 31 条的反例不是标准写法,照旧按原文判。只认 Bash 与 PowerShell 两个工具,其余工具一律 false。
 */
export function isConfirmCommand(toolName, input) {
  if (!COMMAND_TOOLS.has(toolName)) return false;
  const cmd = input?.command;
  if (typeof cmd !== 'string' || overLimit(cmd)) return true;
  if (toolName !== 'Bash') return DANGEROUS_BASH.test(psFold(cmd)) || psDeleteVerb(cmd) || psCommandUnclear(cmd);
  const text = confirmText(cmd);
  return DANGEROUS_BASH.test(text) || NATIVE_AUTO_DELETE.test(text) || bashFindExec(text) || bashCommandUnclear(text);
}

// r241 + r254(R225-6):窄判据下 PowerShell 统一作用域栈扫描(单遍 O(n)),
// 支持完整 ASCII 单/双引号、双引号内 $(...) 子表达式、行/块注释、多语句/管道/换行/重定向区分,
// 并拦截嵌套 shell、反引号、here-string、弯引号、未闭合作用域、静态 :: 调用与 $...(...) 方法调用。
const PS_PLAIN_COMMAND_NAME = /^[A-Za-z][A-Za-z0-9_.-]*$/;
const PS_CURLY_QUOTES = /[\u2018-\u201B\u201C-\u201E]/;
const PS_COMPARE_OPS = new Set([
  '-eq', '-ne', '-lt', '-le', '-gt', '-ge',
  '-ieq', '-ine', '-ceq', '-cne',
  '-like', '-notlike', '-match', '-notmatch',
  '-in', '-notin', '-contains', '-notcontains',
  '-is', '-isnot', '-and', '-or', '-xor',
]);
const PS_BLOCK_LEAD_KEYWORDS = new Set([
  'return', 'throw', 'else', 'do', 'try', 'finally', 'begin', 'process', 'end', 'trap',
]);
const PS_SAFE_VAR_EXPR = /^\$[A-Za-z0-9_:.?^]+$/;
const PS_SAFE_NUMBER = /^[+-]?\d+(?:\.\d+)?$/;
const PS_NARROW_WORD_STOPS = new Set([' ', '\t', '\n', '\r', ';', '|', '&', '{', '}', '(', ')', ',', "'", '"', '`']);

function psSkipSpaceAndBlockComments(cmd, pos) {
  let k = pos;
  while (k < cmd.length) {
    const ch = cmd[k];
    if (ch === ' ' || ch === '\t') { k += 1; continue; }
    if (ch === '<' && cmd[k + 1] === '#') {
      const end = cmd.indexOf('#>', k + 2);
      if (end < 0) return -1;
      k = end + 2;
      continue;
    }
    break;
  }
  return k;
}

function psFollowedByCompareOrClose(cmd, pos) {
  const k = psSkipSpaceAndBlockComments(cmd, pos);
  if (k < 0 || k >= cmd.length) return false;
  if (cmd[k] === '}' || cmd[k] === ')') return true;
  let end = k;
  while (end < cmd.length) {
    const ch = cmd[end];
    if (PS_NARROW_WORD_STOPS.has(ch)) break;
    if (ch === '<' && cmd[end + 1] === '#') break;
    end += 1;
  }
  return end > k && PS_COMPARE_OPS.has(cmd.slice(k, end).toLowerCase());
}

const PS_FOREACH_BLOCK_PARAMS = new Set(['-begin', '-process', '-end', '-parallel']);
// 致命 3(九/十轮):PowerShell provider 写/切路径命令严格禁止动态参数(括号/变量/splatting/非顶层脚本块/管道右侧)
const PS_PROVIDER_WRITE_COMMANDS = new Set([
  'set-item', 'si',
  'new-item', 'ni',
  'copy-item', 'cpi', 'cp', 'copy',
  'move-item', 'mi', 'mv', 'move',
  'rename-item', 'rni', 'ren',
  'set-content', 'sc',
  'add-content', 'ac',
  'set-itemproperty', 'sp',
  'new-itemproperty',
  'set-location', 'sl', 'cd', 'chdir',
  'push-location', 'pushd',
]);
const PS_PROVIDER_MUTATE_COMMANDS = new Set([
  ...PS_PROVIDER_WRITE_COMMANDS,
  'set-variable', 'sv', 'set',
  'new-variable', 'nv',
]);
const PS_UNUSUAL_LINEBREAKS = /[\u0085\u2028\u2029]/;

function createPsNarrowFrame(kind, extra) {
  return {
    kind,
    atCmdStart: true,
    pendingParam: false,
    inForeachStmt: false,
    seenForeachBlock: false,
    inProviderMutateStmt: false,
    inheritedProviderMutate: false,
    inProviderWriteStmt: false,
    afterPipe: false,
    inBareWord: false,
    stmtStartedWithVar: false,
    afterDot: false,
    ...extra,
  };
}

function psNarrowCommandUnclear(cmd) {
  if (PS_CURLY_QUOTES.test(cmd) || PS_UNUSUAL_LINEBREAKS.test(cmd)) return true;
  const n = cmd.length;
  const stack = [createPsNarrowFrame('top')];
  let topCommandCount = 0;
  let sawAnyProviderMutateCmd = false;
  let sawAnyInterpDquote = false;

  for (let i = 0; i < n;) {
    const top = stack[stack.length - 1];
    const c = cmd[i];

    if (top.kind === 'dquote') {
      if (c === '`') {
        const dec = psDecodeBacktickAt(cmd, i);
        if (!dec) return true;
        if (dec.ch === ':') top.hasColon = true;
        else if (dec.ch === ' ' || dec.ch === '\t') top.hasTopSpace = true;
        i = dec.next;
        continue;
      }
      if (c === '"') {
        if (cmd[i + 1] === '"') { i += 2; continue; }
        const dqStart = top.start;
        const hasInterp = top.hasInterp;
        const interpColonNoSpace = hasInterp && top.hasColon && !top.hasTopSpace;
        stack.pop();
        const outer = stack[stack.length - 1];
        if (hasInterp) sawAnyInterpDquote = true;
        if (interpColonNoSpace) return true;
        if (hasInterp && (outer.inProviderMutateStmt || outer.inheritedProviderMutate || sawAnyProviderMutateCmd)) return true;
        if (dqStart >= 0 && hasPsProviderInject(cmd.slice(dqStart + 1, i), true)) return true;
        outer.afterDot = false;
        outer.inBareWord = false;
        // F5:任意闭合双引号后跨空白/块注释紧跟 '(' 拦截引号成员方法调用($obj."Method"())
        const nextK = psSkipSpaceAndBlockComments(cmd, i + 1);
        if (nextK < 0 || cmd[nextK] === '(') return true;
        i += 1;
        continue;
      }
      if (c === '$' && cmd[i + 1] === '(') {
        top.hasInterp = true;
        stack.push(createPsNarrowFrame('subexpr'));
        i += 2;
        continue;
      }
      if (c === '$' && i + 1 < n && (cmd[i + 1] === '{' || cmd[i + 1] === '$' || cmd[i + 1] === '^' || cmd[i + 1] === '?' || PS_SIMPLE_VAR_CHAR.test(cmd[i + 1]))) {
        top.hasInterp = true;
      } else if (c === ':') {
        top.hasColon = true;
      } else if (c === ' ' || c === '\t') {
        top.hasTopSpace = true;
      }
      i += 1;
      continue;
    }

    // 非引号作用域('top' / 'block' / 'subexpr')
    if (c === '`') return true;
    if (c === '@' && (cmd[i + 1] === '"' || cmd[i + 1] === "'")) return true;

    // 致命 1(十一轮):裸词中遇 <# 一律 fail-closed 返回 true(覆盖 a.<# / $a.<# / $x.m<#),消除参数/表达式二义性
    if (c === '<' && cmd[i + 1] === '#') {
      if (top.inBareWord) return true;
      const end = cmd.indexOf('#>', i + 2);
      if (end < 0) return true;
      top.inBareWord = false;
      i = end + 2;
      continue;
    }

    // F4:PowerShell 行注释同时按 \r 与 \n 终止(致命 4:仅 !top.inBareWord 识别行注释)
    if (c === '#' && !top.inBareWord) {
      let k = i + 1;
      while (k < n && cmd[k] !== '\n' && cmd[k] !== '\r') k += 1;
      i = k;
      continue;
    }

    if (c === ':' && cmd[i + 1] === ':') return true;

    if (c === ' ' || c === '\t') { top.inBareWord = false; i += 1; continue; }

    if (c === ',') {
      if (top.inForeachStmt) return true;
      top.inBareWord = false;
      top.afterDot = false;
      i += 1;
      continue;
    }

    if (c === ';' || c === '|' || c === '\n' || c === '\r') {
      if (top.inForeachStmt) {
        if (!top.seenForeachBlock) return true;
        top.inForeachStmt = false;
        top.seenForeachBlock = false;
      }
      // 致命 3c(十轮):管道符后尚未出现下条命令前的换行续行(|\n)保留 afterPipe = true
      const keepPipe = (c === '\n' || c === '\r') && top.atCmdStart && top.afterPipe;
      top.atCmdStart = true;
      top.pendingParam = false;
      top.inProviderMutateStmt = top.inheritedProviderMutate;
      top.inProviderWriteStmt = false;
      top.afterPipe = c === '|' || keepPipe;
      top.inBareWord = false;
      top.stmtStartedWithVar = false;
      // F5:点后允许 \r/\n 换行(如 $obj.\nMethod()),保留 afterDot;分号与管道清除 afterDot
      if (c === ';' || c === '|') top.afterDot = false;
      i += 1;
      continue;
    }

    if (c === '&') {
      if (i > 0 && cmd[i - 1] === '>' && cmd[i + 1] !== '&') { top.inBareWord = true; top.stmtStartedWithVar = false; i += 1; continue; }
      if (cmd[i + 1] === '&') {
        if (top.inForeachStmt) {
          if (!top.seenForeachBlock) return true;
          top.inForeachStmt = false;
          top.seenForeachBlock = false;
        }
        top.atCmdStart = true;
        top.pendingParam = false;
        top.inProviderMutateStmt = top.inheritedProviderMutate;
        top.inProviderWriteStmt = false;
        top.afterPipe = false;
        top.inBareWord = false;
        top.stmtStartedWithVar = false;
        top.afterDot = false;
        i += 2;
        continue;
      }
      return true;
    }

    // 致命 1(十一轮) + 致命 2(十二轮) + 致命 4(十三轮):非顶层以变量起头的语句(含 $a, ${b} / [object]$b / $b[0] / $α)遇赋值符切右值命令
    if (top.kind !== 'top' && top.stmtStartedWithVar) {
      let assignOpLen = 0;
      if (c === '=') assignOpLen = 1;
      else if ((c === '+' || c === '-' || c === '*' || c === '/' || c === '%') && cmd[i + 1] === '=') assignOpLen = 2;
      else if (c === '?' && cmd[i + 1] === '?' && cmd[i + 2] === '=') assignOpLen = 3;
      if (assignOpLen > 0) {
        top.atCmdStart = true;
        top.inProviderMutateStmt = top.inheritedProviderMutate;
        top.inProviderWriteStmt = false;
        top.inBareWord = false;
        top.stmtStartedWithVar = false;
        top.afterDot = false;
        i += assignOpLen;
        continue;
      }
    }

    if (c === '{') {
      // I4:ForEach-Object 遇首个 {...} 后不清空 inForeachStmt,整条语句段结束前持续守卫
      if (top.inProviderWriteStmt) return true;
      if (top.inForeachStmt) top.seenForeachBlock = true;
      top.afterDot = false;
      top.inBareWord = false;
      stack.push(createPsNarrowFrame('block'));
      i += 1;
      continue;
    }

    if ((c === '$' || c === '@') && cmd[i + 1] === '(') {
      if (top.inForeachStmt || top.inProviderWriteStmt || top.afterDot) return true;
      top.afterDot = false;
      top.inBareWord = false;
      const inheritPM = top.inProviderMutateStmt || top.inheritedProviderMutate;
      stack.push(createPsNarrowFrame('subexpr', { inProviderMutateStmt: inheritPM, inheritedProviderMutate: inheritPM }));
      i += 2;
      continue;
    }

    if (c === '(') {
      if (top.inForeachStmt || top.afterDot || top.inProviderWriteStmt) return true;
      top.inBareWord = false;
      const inheritPM = top.inProviderMutateStmt || top.inheritedProviderMutate;
      stack.push(createPsNarrowFrame('subexpr', { inProviderMutateStmt: inheritPM, inheritedProviderMutate: inheritPM }));
      i += 1;
      continue;
    }

    if (c === '}') {
      if (top.kind !== 'block' || (top.inForeachStmt && !top.seenForeachBlock)) return true;
      stack.pop();
      stack[stack.length - 1].inBareWord = false;
      i += 1;
      continue;
    }

    if (c === ')') {
      if (top.kind !== 'subexpr' || (top.inForeachStmt && !top.seenForeachBlock)) return true;
      stack.pop();
      const parent = stack[stack.length - 1];
      parent.inBareWord = false;
      if (parent.kind === 'block' && parent.pendingParam) {
        parent.atCmdStart = true;
        parent.pendingParam = false;
      }
      i += 1;
      continue;
    }

    if (c === "'") {
      if (top.inForeachStmt) return true;
      // 致命 4(九轮):词中裸单引号(如 a+' / a.' / a:' / a=')直接 fail-closed 拦截
      if (top.inBareWord) return true;
      top.afterDot = false;
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (cmd[j] === "'") {
          if (cmd[j + 1] === "'") { j += 2; continue; }
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closed) return true;
      if (hasPsProviderInject(cmd.slice(i + 1, j - 1), false)) return true;
      // F5:任意闭合单引号后跨空白/块注释紧跟 '(' 拦截引号成员方法调用($obj.'Method'())
      const nextK = psSkipSpaceAndBlockComments(cmd, j);
      if (nextK < 0 || cmd[nextK] === '(') return true;
      if (top.atCmdStart) {
        if (top.kind === 'top') return true;
        if (!psFollowedByCompareOrClose(cmd, j)) return true;
        top.atCmdStart = false;
      }
      i = j;
      continue;
    }

    if (c === '"') {
      if (top.inForeachStmt) return true;
      // 致命 4(九轮):词中裸双引号(如 a+" / a." / a:")直接 fail-closed 拦截
      if (top.inBareWord) return true;
      const wasAfterDot = top.afterDot;
      top.afterDot = false;
      if (top.atCmdStart && !wasAfterDot) {
        if (top.kind === 'top') return true;
        let j = i + 1;
        let closed = false;
        let hasInterp = false;
        let hasColon = false;
        let hasTopSpace = false;
        while (j < n) {
          const ch = cmd[j];
          if (ch === '`' || (ch === '$' && cmd[j + 1] === '(')) return true;
          if (ch === '"') {
            if (cmd[j + 1] === '"') { j += 2; continue; }
            closed = true;
            j += 1;
            break;
          }
          if (ch === '$' && j + 1 < n && (cmd[j + 1] === '{' || cmd[j + 1] === '$' || cmd[j + 1] === '^' || cmd[j + 1] === '?' || PS_SIMPLE_VAR_CHAR.test(cmd[j + 1]))) hasInterp = true;
          else if (ch === ':') hasColon = true;
          else if (ch === ' ' || ch === '\t') hasTopSpace = true;
          j += 1;
        }
        if (!closed) return true;
        if (hasInterp) sawAnyInterpDquote = true;
        if (hasInterp && (top.inProviderMutateStmt || top.inheritedProviderMutate || sawAnyProviderMutateCmd || (hasColon && !hasTopSpace))) return true;
        if (hasPsProviderInject(cmd.slice(i + 1, j - 1), true)) return true;
        const nextK = psSkipSpaceAndBlockComments(cmd, j);
        if (nextK < 0 || cmd[nextK] === '(') return true;
        if (!psFollowedByCompareOrClose(cmd, j)) return true;
        top.atCmdStart = false;
        i = j;
        continue;
      }
      stack.push({ kind: 'dquote', start: i, hasInterp: false, hasColon: false, hasTopSpace: false });
      i += 1;
      continue;
    }

    // 普通词扫描(致命 1 十一轮 + 致命 2 十二轮 + 致命 4 十三轮:词中 <# fail-closed;${...} 整词扫描;非顶层变量首词语句在赋值符处断词)
    let j = i;
    const canBreakAtAssign = top.kind !== 'top' && (top.stmtStartedWithVar || (top.atCmdStart && (cmd[i] === '$' || cmd[i] === '[')));
    while (j < n) {
      const ch = cmd[j];
      if (ch === '$' && cmd[j + 1] === '{') {
        const closeBrace = cmd.indexOf('}', j + 2);
        if (closeBrace < 0) return true;
        const braceInner = cmd.slice(j + 2, closeBrace);
        if (braceInner.includes('`') || braceInner.includes('\n') || braceInner.includes('\r')) return true;
        j = closeBrace + 1;
        continue;
      }
      if (PS_NARROW_WORD_STOPS.has(ch)) break;
      if (canBreakAtAssign) {
        if (ch === '=') break;
        if ((ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%') && cmd[j + 1] === '=') break;
        if (ch === '?' && cmd[j + 1] === '?' && cmd[j + 2] === '=') break;
      }
      if (ch === '<' && cmd[j + 1] === '#') return true;
      if (ch === '@' && (cmd[j + 1] === '"' || cmd[j + 1] === "'" || cmd[j + 1] === '(')) break;
      if (ch === '$' && cmd[j + 1] === '(') break;
      j += 1;
    }
    const tok = cmd.slice(i, j);
    i = j;
    top.inBareWord = true;

    const wasAfterDot = top.afterDot;
    top.afterDot = tok.endsWith('.');

    if (top.atCmdStart && !wasAfterDot && i < n && (cmd[i] === "'" || cmd[i] === '"' || cmd[i] === '`')) return true;
    if (tok.includes('::') || hasPsProviderInject(tok, false)) return true;
    // F5:任意非 $ 与 $ 接收者及点后成员访问(含点后换行/块注释)的方法调用统一拦截
    if (
      wasAfterDot
      || tok.startsWith('$')
      || ((!top.atCmdStart || tok.startsWith('.') || cmd[i] === '(') && tok.includes('.'))
    ) {
      const nextK = psSkipSpaceAndBlockComments(cmd, i);
      if (nextK < 0 || cmd[nextK] === '(') return true;
    }

    if (top.atCmdStart) {
      if (top.kind === 'top') {
        topCommandCount += 1;
        if (!PS_PLAIN_COMMAND_NAME.test(tok) || isPsNestedShell(tok)) return true;
        const norm = normalizePsFirstWord(tok);
        if (norm === 'foreach-object' || norm === 'foreach') {
          top.inForeachStmt = true;
          top.seenForeachBlock = false;
        }
        if (PS_PROVIDER_WRITE_COMMANDS.has(norm)) {
          if (top.afterPipe) return true;
          top.inProviderWriteStmt = true;
        }
        if (PS_PROVIDER_MUTATE_COMMANDS.has(norm)) {
          top.inProviderMutateStmt = true;
          sawAnyProviderMutateCmd = true;
          if (sawAnyInterpDquote) return true;
        }
        top.atCmdStart = false;
      } else {
        const low = tok.toLowerCase();
        if (top.kind === 'block' && low === 'param') {
          top.pendingParam = true;
          top.atCmdStart = false;
        } else if (PS_BLOCK_LEAD_KEYWORDS.has(low)) {
          top.atCmdStart = true;
        } else if (PS_PLAIN_COMMAND_NAME.test(tok) && !isPsNestedShell(tok)) {
          const norm = normalizePsFirstWord(tok);
          if (norm === 'foreach-object' || norm === 'foreach') {
            top.inForeachStmt = true;
            top.seenForeachBlock = false;
          }
          // 致命 3(九轮):非顶层脚本块/子表达式内出现 provider 写命令直接 fail-closed
          if (PS_PROVIDER_WRITE_COMMANDS.has(norm)) return true;
          if (PS_PROVIDER_MUTATE_COMMANDS.has(norm)) {
            top.inProviderMutateStmt = true;
            sawAnyProviderMutateCmd = true;
            if (sawAnyInterpDquote) return true;
          }
          top.atCmdStart = false;
        } else if (PS_SAFE_VAR_EXPR.test(tok)) {
          top.stmtStartedWithVar = true;
          top.atCmdStart = false;
        } else if (PS_SAFE_NUMBER.test(tok)) {
          top.atCmdStart = false;
        } else {
          return true;
        }
      }
    } else if (top.inProviderWriteStmt && (tok.includes('$') || tok.startsWith('@'))) {
      return true;
    } else if (top.inForeachStmt) {
      // I4:ForEach-Object / foreach 整条语句段内仅允许合法脚本块引导参数与 {...}
      if (!PS_FOREACH_BLOCK_PARAMS.has(tok.toLowerCase())) return true;
    }
  }

  return stack.length > 1
    || topCommandCount === 0
    || (stack[0].inForeachStmt && !stack[0].seenForeachBlock)
    || (sawAnyProviderMutateCmd && sawAnyInterpDquote);
}

/**
 * r241 窄判据:逐步确认、规划、自动三档卡片的强制确认(卡上没有「始终允许」,会话白名单不代答,应答须界面点击);
 * 后台代理 PermissionRequest 卡由服务端用它重判。这几处原生本来就询问,它只决定卡能否「始终允许」与被白名单代答,宁窄。
 *   Bash:对 confirmText 判删除闭集(NATIVE_AUTO_DELETE)、文件破坏项(FILE_DESTROY_BASH)、命令词认不出(bashCommandUnclear:
 *     命令词带引号、变量、通配符,bash -c / eval 的参数等);heredoc 本身不算(执行前检查判据才算)。
 *   PowerShell:删除动词(psDeleteVerb,含 .Delete( 与 ::Delete()、文件破坏项(折叠后判)、以及 psNarrowCommandUnclear 统一作用域栈扫描。
 *   超长或形态未知(command 不是字符串)按命中处理;其余工具一律 false。
 * 签名:isNarrowConfirmCommand(toolName: string, input: { command?: unknown } | undefined) => boolean。
 */
export function isNarrowConfirmCommand(toolName, input) {
  if (!COMMAND_TOOLS.has(toolName)) return false;
  const cmd = input?.command;
  if (typeof cmd !== 'string' || overLimit(cmd)) return true;
  if (toolName === 'Bash') {
    const text = confirmText(cmd);
    return NATIVE_AUTO_DELETE.test(text) || bashFindExec(text) || FILE_DESTROY_BASH.test(text) || bashCommandUnclear(text);
  }
  return psDeleteVerb(cmd) || FILE_DESTROY_BASH.test(psFold(cmd)) || psNarrowCommandUnclear(cmd);
}

/**
 * r241 危险命令判断(取代 chat.js 只认 Bash 的 isDangerousBash;前端红卡与白名单豁免用同一份):卡片去掉「始终允许」、
 * autoDecide 危险命令弹卡、第三方「自动」档执行前检查。按用户卡点 1 的选择(选项 3:两种 Shell 都按删除命令先问):
 *   Bash:危险清单(DANGEROUS_BASH)或删除闭集(NATIVE_AUTO_DELETE,rm、rmdir 一族)、带 -exec 系或 -delete 参数的 find(bashFindExec);
 *   PowerShell:危险清单(折叠无点 i、长 s 之后判)或删除动词(psDeleteVerb,含 .Delete( 与 ::Delete();
 *   超长或形态未知(command 不是字符串)按危险;其余工具一律 false。
 * 默认 Bash 对 confirmText 判(标准提交写法正文里的 rm -rf 字样不算);opts.original === true 时对原文判(第三方「自动」档执行前检查用:
 * 那里不弹卡就交审核模型,正文写了 rm -rf 仍要弹卡)。
 * 签名:isDangerousCommand(toolName: string, input: { command?: unknown } | undefined, opts?: { original?: boolean }) => boolean。
 */
export function isDangerousCommand(toolName, input, { original = false } = {}) {
  if (!COMMAND_TOOLS.has(toolName)) return false;
  const cmd = input?.command;
  if (typeof cmd !== 'string' || overLimit(cmd)) return true;
  if (toolName === 'Bash') {
    const text = original === true ? cmd : confirmText(cmd);
    return DANGEROUS_BASH.test(text) || NATIVE_AUTO_DELETE.test(text) || bashFindExec(text);
  }
  return DANGEROUS_BASH.test(psFold(cmd)) || psDeleteVerb(cmd);
}

/**
 * 「接受编辑」档执行前检查要拦下来问人的命令(钩子返回 ask):删除闭集与文件破坏项、PowerShell 删除动词与认不准的写法(PS_UNCLEAR)、
 * 超长或形态未知的命令。
 * 危险命令清单的其余项不在这里(原生会询问,见上面 OTHER_DANGEROUS_BASH 的注释)。
 * Bash 的 heredoc(9.10 第 29 条,取代第 26 条的通用剔除):整条命令是标准的多行提交说明写法(canonicalHeredocText)时,
 * "$(cat <<'D' … )" 整段换成占位双引号串,文件破坏、删除闭集、认不准三项判定都看换后的文本(只用于判定,交给命令行的命令不变);
 * 不是标准写法、且命令里任何位置出现 <<(<<< 除外,引号、注释、算术里的也算)时按认不准询问;其余照旧。
 */
export function isHookConfirmCommand(toolName, input) {
  if (!COMMAND_TOOLS.has(toolName)) return false;
  const cmd = input?.command;
  if (typeof cmd !== 'string' || overLimit(cmd)) return true;
  if (toolName !== 'Bash') return FILE_DESTROY_BASH.test(psFold(cmd)) || psDeleteVerb(cmd) || psCommandUnclear(cmd);
  const text = confirmText(cmd);
  // 没换占位(text 与原文相同)= 不是标准写法;换了占位的文本必与原文不同(原文第一行含 $(cat <<'D',占位里没有)
  if (text === cmd && hasHeredocOp(cmd)) return true;
  return FILE_DESTROY_BASH.test(text) || NATIVE_AUTO_DELETE.test(text) || bashFindExec(text) || bashCommandUnclear(text);
}

// 档位宽窄(方案 9.1):规划 = 逐步确认 = 不打扰 < 接受编辑 < 自动 < 放任。认不出的档位返回 null。
const MODE_BREADTH = { plan: 0, default: 0, dontAsk: 0, acceptEdits: 1, auto: 2, bypassPermissions: 3 };
// r313:六档严格度全序(与 MODE_BREADTH 严格单调反向一致,同级 0 内取确定性安全顺序 plan > dontAsk > default)。
export const MODE_STRICTNESS = Object.freeze({
  plan: 5,
  dontAsk: 4,
  default: 3,
  acceptEdits: 2,
  auto: 1,
  bypassPermissions: 0,
});
export function strictestPermissionMode(modes) {
  let best = null;
  let bestRank = -1;
  for (const mode of modes || []) {
    if (typeof mode !== 'string' || !Object.prototype.hasOwnProperty.call(MODE_STRICTNESS, mode)) continue;
    const rank = MODE_STRICTNESS[mode];
    if (rank > bestRank) {
      best = mode;
      bestRank = rank;
    }
  }
  return best;
}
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
// 不配对、不加引号的 heredoc 正文里有命令替换、heredoc 结束词写法认不出、找不到结束行)同样询问。
// 「接受编辑」档执行前检查对 heredoc 另有更严的规则(第 29 条,见 isHookConfirmCommand 与 canonicalHeredocText)。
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
  coproc: { flags: new Set(), withArg: new Set() }, // r241 安全审计重要 1:coproc 'rm' 这类写法按命令词认
  // r241 安全复审重要 2:busybox <命令>、setsid、doas(OpenBSD 的 sudo)、caffeinate(macOS)都把后面的词当命令执行
  busybox: { flags: new Set(), withArg: new Set() },
  setsid: { flags: new Set(['-c', '-f', '-w', '--ctty', '--fork', '--wait']), withArg: new Set() },
  doas: { flags: new Set(['-n', '-s', '-L']), withArg: new Set(['-u', '-C']) },
  caffeinate: { flags: new Set(['-d', '-i', '-m', '-s', '-u']), withArg: new Set(['-t', '-w']) },
  timeout: {
    flags: new Set(['-v', '--verbose', '--foreground', '--preserve-status']),
    withArg: new Set(['-k', '-s', '--kill-after', '--signal']),
    attached: /^(?:-[ks].|--(?:kill-after|signal)=)/,
    operand: /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|0[xX](?:[0-9a-fA-F]+(?:\.[0-9a-fA-F]*)?|\.[0-9a-fA-F]+)(?:[pP][+-]?\d+)?|inf(?:inity)?)[smhd]?$/i,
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
// 后面的字符)认不出;不加引号的词里有其余空白字符(\r、换页、不换行空格等)也认不出(第 29 条:只保留第 26 条里让判定更严的部分,
// 结束词的切分与提交 8c4aa3b7d 不同的写法一律询问)。
const HEREDOC_WORD_END = /[ \t\n;&|()<>]/;
function readHeredocDelimiter(cmd, i, allowMixedQuotes = false) {
  let dash = false;
  if (allowMixedQuotes) {
    i = skipLineContinuations(cmd, i);
    if (cmd[i] === '-') { dash = true; i += 1; }
    while (cmd[i] === ' ' || cmd[i] === '\t' || (cmd[i] === '\\' && cmd[i + 1] === '\n')) {
      i += (cmd[i] === '\\' ? 2 : 1);
    }
    let j = i;
    let delim = '';
    let quoted = false;
    let hasToken = false;
    while (j < cmd.length && !HEREDOC_WORD_END.test(cmd[j])) {
      const ch = cmd[j];
      if (ch === '$') {
        const qPos = skipLineContinuations(cmd, j + 1);
        if (cmd[qPos] === "'") {
          const close = closeQuoted(cmd, qPos + 1, "'");
          if (close < 0) return null;
          delim += decodeAnsiCQuoted(cmd, qPos + 1, close);
          quoted = true;
          hasToken = true;
          j = close + 1;
          continue;
        }
        if (cmd[qPos] === '"') {
          j = qPos + 1;
          let closed = false;
          while (j < cmd.length) {
            if (cmd[j] === '\\' && j + 1 < cmd.length && '"\\$`'.includes(cmd[j + 1])) {
              delim += cmd[j + 1];
              j += 2;
              continue;
            }
            if (cmd[j] === '\\' && cmd[j + 1] === '\n') {
              j += 2;
              continue;
            }
            if (cmd[j] === '"') { closed = true; j += 1; break; }
            delim += cmd[j];
            j += 1;
          }
          if (!closed) return null;
          quoted = true;
          hasToken = true;
          continue;
        }
      }
      if (ch === "'") {
        const close = cmd.indexOf("'", j + 1);
        if (close < 0) return null;
        delim += cmd.slice(j + 1, close);
        quoted = true;
        hasToken = true;
        j = close + 1;
        continue;
      }
      if (ch === '"') {
        j += 1;
        let closed = false;
        while (j < cmd.length) {
          if (cmd[j] === '\\' && j + 1 < cmd.length && '"\\$`'.includes(cmd[j + 1])) {
            delim += cmd[j + 1];
            j += 2;
            continue;
          }
          if (cmd[j] === '\\' && cmd[j + 1] === '\n') {
            j += 2;
            continue;
          }
          if (cmd[j] === '"') { closed = true; j += 1; break; }
          delim += cmd[j];
          j += 1;
        }
        if (!closed) return null;
        quoted = true;
        hasToken = true;
        continue;
      }
      if (ch === '\\') {
        if (j + 1 >= cmd.length) return null;
        if (cmd[j + 1] === '\n') { j += 2; continue; }
        delim += cmd[j + 1];
        quoted = true;
        hasToken = true;
        j += 2;
        continue;
      }
      delim += ch;
      hasToken = true;
      j += 1;
    }
    if (!hasToken) return null;
    return { delim, quoted, dash, next: j };
  }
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
  if (!word || /["'$`]/.test(word) || word.endsWith('\\') || /\s/.test(word)) return null;
  return { delim: word.replace(/\\/g, ''), quoted: word.includes('\\'), dash, next: j };
}
// 跳过双引号串(start 在开引号之后),支持双引号内 ${...}、$(...) 与反引号嵌套(I2),带深度上限防极深嵌套爆栈。
const MAX_PAREN_NEST_DEPTH = 64;
function skipDoubleSimple(cmd, start, nestDepth = 0) {
  if (nestDepth > MAX_PAREN_NEST_DEPTH) return -1;
  const stack = ['dquote'];
  for (let j = start; j < cmd.length; j += 1) {
    const ch = cmd[j];
    const top = stack[stack.length - 1];
    if (ch === '\\') { j += 1; continue; }
    if (ch === '`') {
      let q = j + 1;
      while (q < cmd.length && cmd[q] !== '`') {
        if (cmd[q] === '\\') {
          const nx = cmd[q + 1];
          if (nx === '\\' || nx === '$' || nx === '`' || nx === '"' || nx === '\n') { q += 2; continue; }
        }
        q += 1;
      }
      if (q >= cmd.length) return -1;
      j = q;
      continue;
    }
    if (top === 'dquote') {
      if (ch === '"') {
        stack.pop();
        if (stack.length === 0) return j;
        continue;
      }
      if (ch === '$') {
        const k = skipLineContinuations(cmd, j + 1);
        if (cmd[k] === '(') {
          const subEnd = closeParen(cmd, k + 1, nestDepth + 1);
          if (subEnd < 0) return -1;
          j = subEnd;
          continue;
        }
        if (cmd[k] === '[') {
          const arEnd = scanOldArithBracket(cmd, k + 1);
          if (arEnd < 0) return -1;
          j = arEnd;
          continue;
        }
        if (cmd[k] === '{') { stack.push('brace'); j = k; }
      }
      continue;
    }
    if (ch === '"') { stack.push('dquote'); continue; }
    if (ch === '$') {
      const k = skipLineContinuations(cmd, j + 1);
      if (cmd[k] === '(') {
        const subEnd = closeParen(cmd, k + 1, nestDepth + 1);
        if (subEnd < 0) return -1;
        j = subEnd;
        continue;
      }
      if (cmd[k] === '[') {
        const arEnd = scanOldArithBracket(cmd, k + 1);
        if (arEnd < 0) return -1;
        j = arEnd;
        continue;
      }
      if (cmd[k] === '{') { stack.push('brace'); j = k; }
      continue;
    }
    if (ch === '}') { stack.pop(); continue; }
  }
  return -1;
}
// 致命 3:跳过未引号 ${...} 参数展开(start 在 '{' 之后),不压裸 '{',支持引号/转义/嵌套 ${...}/$(...)/反引号。
function skipBraceSimple(cmd, start, nestDepth = 0) {
  if (nestDepth > MAX_PAREN_NEST_DEPTH) return -1;
  let braceDepth = 1;
  for (let j = start; j < cmd.length; j += 1) {
    const ch = cmd[j];
    if (ch === '\\') { j += 1; continue; }
    if (ch === "'") {
      const end = cmd.indexOf("'", j + 1);
      if (end < 0) return -1;
      j = end;
      continue;
    }
    if (ch === '"') {
      const end = skipDoubleSimple(cmd, j + 1, nestDepth + 1);
      if (end < 0) return -1;
      j = end;
      continue;
    }
    if (ch === '`') {
      let q = j + 1;
      while (q < cmd.length && cmd[q] !== '`') q += cmd[q] === '\\' ? 2 : 1;
      if (q >= cmd.length) return -1;
      j = q;
      continue;
    }
    if (ch === '$') {
      const k = skipLineContinuations(cmd, j + 1);
      if (cmd[k] === "'") {
        const end = closeQuoted(cmd, k + 1, "'");
        if (end < 0) return -1;
        j = end;
        continue;
      }
      if (cmd[k] === '"') {
        const end = skipDoubleSimple(cmd, k + 1, nestDepth + 1);
        if (end < 0) return -1;
        j = end;
        continue;
      }
      if (cmd[k] === '(') {
        const end = closeParen(cmd, k + 1, nestDepth + 1);
        if (end < 0) return -1;
        j = end;
        continue;
      }
      if (cmd[k] === '[') {
        const end = scanOldArithBracket(cmd, k + 1);
        if (end < 0) return -1;
        j = end;
        continue;
      }
      if (cmd[k] === '{') {
        braceDepth += 1;
        j = k;
        continue;
      }
    }
    if (ch === '}' && --braceDepth === 0) return j;
  }
  return -1;
}
// 从 start 起找与已打开的 ( 配对的 ),跳过引号(含双引号内 ${...}/$(...)/反引号嵌套)、词首 # 注释、case...in...esac 模式段、转义与反引号;找不到返回 -1。
// 区间里出现 heredoc(<<,不含 <<< here-string)返回 -1:正文里的 ) 会让这里提前收尾、与 bash 的解析错位(9.10 第 20d 条)。
function closeParen(cmd, start, nestDepth = 0) {
  if (nestDepth > MAX_PAREN_NEST_DEPTH) return -1;
  let depth = 1;
  let inWord = false;
  let cmdStart = true;
  let pendingTimeOpt = false;
  let pendingCoprocName = false;
  let pendingFuncName = false;
  let afterCmdIdent = false;
  let curWord = '';
  let wordLen = 0;
  let wordPure = true;
  let wordFuncOk = true;
  let wordIdentOk = true;
  const caseStack = [];
  const parenRestoreStack = [];
  const topCaseAtDepth = () => {
    if (caseStack.length === 0) return null;
    const topC = caseStack[caseStack.length - 1];
    return topC.depth === depth ? topC : null;
  };
  const flush = () => {
    if (!inWord) return;
    const tc = topCaseAtDepth();
    const cs = tc ? tc.state : null;
    const inCmdPos = cs === null || cs === 'body';
    afterCmdIdent = false;
    const isKeyword = wordPure && CASE_NON_FUNC_KEYWORDS.has(curWord);
    const isValidFuncName = wordFuncOk && wordLen > 0 && !isKeyword;
    const isValidCoprocName = wordIdentOk && wordLen > 0 && !isKeyword;
    if (wordPure) {
      if (curWord === 'case' && cmdStart && inCmdPos) {
        caseStack.push({ state: 'header', depth });
        cmdStart = false;
        pendingTimeOpt = false;
        pendingCoprocName = false;
        pendingFuncName = false;
      } else if (cs === 'header' && curWord === 'in') {
        tc.state = 'patternStart';
        cmdStart = true;
        pendingTimeOpt = false;
        pendingCoprocName = false;
        pendingFuncName = false;
      } else if ((cs === 'patternStart' || cs === 'body') && curWord === 'esac' && cmdStart) {
        caseStack.pop();
        cmdStart = false;
        pendingTimeOpt = false;
        pendingCoprocName = false;
        pendingFuncName = false;
      } else if (inCmdPos && cmdStart && curWord === 'time') {
        pendingTimeOpt = true;
        pendingCoprocName = false;
        pendingFuncName = false;
      } else if (inCmdPos && cmdStart && curWord === 'coproc') {
        pendingCoprocName = true;
        pendingTimeOpt = false;
        pendingFuncName = false;
      } else if (inCmdPos && cmdStart && curWord === 'function') {
        pendingFuncName = true;
        pendingTimeOpt = false;
        pendingCoprocName = false;
      } else if (inCmdPos && pendingTimeOpt && curWord === '-p') {
        pendingTimeOpt = false;
      } else if (inCmdPos && pendingFuncName && isValidFuncName) {
        pendingFuncName = false;
        afterCmdIdent = true;
      } else if (inCmdPos && pendingCoprocName && isValidCoprocName) {
        pendingCoprocName = false;
      } else {
        pendingTimeOpt = false;
        pendingCoprocName = false;
        pendingFuncName = false;
        if (cs === 'patternStart') tc.state = 'patternCont';
        if (cmdStart && !(inCmdPos && CASE_LEAD_KEYWORDS.has(curWord))) {
          if (inCmdPos && isValidFuncName) afterCmdIdent = true;
          cmdStart = false;
        }
      }
    } else if (inCmdPos && pendingFuncName && isValidFuncName) {
      pendingFuncName = false;
      afterCmdIdent = true;
    } else if (inCmdPos && pendingCoprocName && isValidCoprocName) {
      pendingCoprocName = false;
    } else if (inCmdPos && cmdStart && isValidFuncName) {
      pendingTimeOpt = false;
      pendingCoprocName = false;
      pendingFuncName = false;
      afterCmdIdent = true;
      cmdStart = false;
    } else {
      pendingTimeOpt = false;
      pendingCoprocName = false;
      pendingFuncName = false;
      if (cs === 'patternStart') tc.state = 'patternCont';
      cmdStart = false;
    }
    inWord = false;
    curWord = '';
    wordLen = 0;
    wordPure = true;
    wordFuncOk = true;
    wordIdentOk = true;
  };
  for (let i = start; i < cmd.length; i += 1) {
    const c = cmd[i];
    if (c === '\\') {
      if (cmd[i + 1] === '\n') { i += 1; continue; }
      afterCmdIdent = false;
      inWord = true;
      wordPure = false;
      wordFuncOk = false;
      wordIdentOk = false;
      wordLen += 1;
      i += 1;
      continue;
    }
    // I3:词首 # 注释跳过至换行
    if (c === '#' && !inWord) {
      const nl = cmd.indexOf('\n', i);
      if (nl < 0) return -1;
      i = nl;
      afterCmdIdent = false;
      const tc = topCaseAtDepth();
      if (!tc || (tc.state !== 'header' && tc.state !== 'patternCont')) {
        cmdStart = true;
        pendingTimeOpt = false;
        pendingCoprocName = false;
        pendingFuncName = false;
      }
      continue;
    }
    if (c === '<') {
      const p2 = skipLineContinuations(cmd, i + 1);
      if (cmd[p2] === '<') {
        flush();
        const p3 = skipLineContinuations(cmd, p2 + 1);
        if (cmd[p3] !== '<') return -1;
        i = p3;
        continue;
      }
    }
    // 致命 1 + 致命 3:识别 ANSI-C $'...'、${...} 参数展开与 $(...) 命令替换(强制进内层括号,不落入 case 前导 '(')
    if (c === '$') {
      const j = skipLineContinuations(cmd, i + 1);
      if (cmd[j] === "'") {
        const end = closeQuoted(cmd, j + 1, "'");
        if (end < 0) return -1;
        inWord = true;
        wordPure = false;
        wordFuncOk = false;
        wordIdentOk = false;
        wordLen += 1;
        i = end;
        continue;
      }
      if (cmd[j] === '{') {
        const end = skipBraceSimple(cmd, j + 1, nestDepth + 1);
        if (end < 0) return -1;
        inWord = true;
        wordPure = false;
        wordFuncOk = false;
        wordIdentOk = false;
        wordLen += 1;
        i = end;
        continue;
      }
      if (cmd[j] === '(') {
        const end = closeParen(cmd, j + 1, nestDepth + 1);
        if (end < 0) return -1;
        inWord = true;
        wordPure = false;
        wordFuncOk = false;
        wordIdentOk = false;
        wordLen += 1;
        i = end;
        continue;
      }
      if (cmd[j] === '[') {
        const end = scanOldArithBracket(cmd, j + 1);
        if (end < 0) return -1;
        inWord = true;
        wordPure = false;
        wordFuncOk = false;
        wordIdentOk = false;
        wordLen += 1;
        i = end;
        continue;
      }
    }
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      if (j < 0) return -1;
      inWord = true;
      wordPure = false;
      wordFuncOk = false;
      wordIdentOk = false;
      wordLen += 1;
      i = j;
      continue;
    }
    if (c === '"') {
      const j = skipDoubleSimple(cmd, i + 1, nestDepth + 1);
      if (j < 0) return -1;
      inWord = true;
      wordPure = false;
      wordFuncOk = false;
      wordIdentOk = false;
      wordLen += 1;
      i = j;
      continue;
    }
    if (c === '`') {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== '`') j += cmd[j] === '\\' ? 2 : 1;
      if (j >= cmd.length) return -1;
      inWord = true;
      wordPure = false;
      wordFuncOk = false;
      wordIdentOk = false;
      wordLen += 1;
      i = j;
      continue;
    }
    if (c === ';' && (cmd[i + 1] === ';' || cmd[i + 1] === '&')) {
      flush();
      const tc = topCaseAtDepth();
      if (tc && tc.state === 'body') tc.state = 'patternStart';
      cmdStart = true;
      pendingTimeOpt = false;
      pendingCoprocName = false;
      pendingFuncName = false;
      i += (cmd[i + 1] === ';' && cmd[i + 2] === '&') ? 2 : 1;
      continue;
    }
    if (c === '(') {
      const wasInWord = inWord;
      const wasCmdStart = cmdStart;
      const wasAfterCmdIdent = afterCmdIdent;
      const prevChar = i > start ? cmd[i - 1] : '';
      const wasFuncAtCmdStart = wasInWord && wasCmdStart && wordFuncOk
        && wordLen > 0
        && !(wordPure && CASE_NON_FUNC_KEYWORDS.has(curWord));
      flush();
      afterCmdIdent = false;
      const tc = topCaseAtDepth();
      if (!wasInWord && tc && (tc.state === 'patternStart' || tc.state === 'patternCont')) {
        tc.state = 'patternCont';
        cmdStart = false;
        pendingTimeOpt = false;
        pendingCoprocName = false;
        pendingFuncName = false;
        continue;
      }
      const restoreCmdStart = (!wasInWord && (wasCmdStart || wasAfterCmdIdent) && prevChar !== '<' && prevChar !== '>') || wasFuncAtCmdStart;
      parenRestoreStack.push({ restoreCmdStart, prevCmdStart: cmdStart });
      depth += 1;
      cmdStart = true;
      pendingTimeOpt = false;
      pendingCoprocName = false;
      pendingFuncName = false;
      continue;
    }
    if (c === ')') {
      flush();
      afterCmdIdent = false;
      const tc = topCaseAtDepth();
      if (tc && (tc.state === 'patternStart' || tc.state === 'patternCont')) {
        tc.state = 'body';
        cmdStart = true;
        pendingTimeOpt = false;
        pendingCoprocName = false;
        pendingFuncName = false;
        continue;
      }
      // 重要 1(八轮):退出任意层括号(包括内层子 shell)前若存在属于当前深度的未闭合 caseStack,立即 fail-closed 返回 -1
      const newDepth = depth - 1;
      if (caseStack.length > 0 && caseStack[caseStack.length - 1].depth > newDepth) return -1;
      depth = newDepth;
      if (depth === 0) return i;
      const pInfo = parenRestoreStack.pop();
      const tcAfter = topCaseAtDepth();
      if (pInfo && pInfo.restoreCmdStart) {
        if (!tcAfter || (tcAfter.state !== 'header' && tcAfter.state !== 'patternCont')) {
          cmdStart = true;
          pendingTimeOpt = false;
          pendingCoprocName = false;
          pendingFuncName = false;
        }
      } else {
        cmdStart = pInfo ? pInfo.prevCmdStart : false;
        pendingTimeOpt = false;
        pendingCoprocName = false;
        pendingFuncName = false;
      }
      continue;
    }
    if (FIND_WORD_BREAKS.has(c)) {
      flush();
      if (c !== ' ' && c !== '\t') afterCmdIdent = false;
      const tc = topCaseAtDepth();
      const cs = tc ? tc.state : null;
      if (cs === 'patternStart' && c === '|') {
        tc.state = 'patternCont';
        cmdStart = false;
        pendingTimeOpt = false;
        pendingCoprocName = false;
        pendingFuncName = false;
      } else if (cs === 'header' || cs === 'patternCont') {
        if (c === ';' || c === '&') {
          cmdStart = true;
          pendingTimeOpt = false;
          pendingCoprocName = false;
          pendingFuncName = false;
        }
      } else if (c === ';' || c === '&' || c === '\n' || (c === '|' && cs !== 'patternStart')) {
        cmdStart = true;
        pendingTimeOpt = false;
        pendingCoprocName = false;
        pendingFuncName = false;
      }
      continue;
    }
    afterCmdIdent = false;
    if (wordPure) {
      if (curWord.length < 16) curWord += c;
      else wordPure = false;
    }
    if (wordIdentOk) {
      if (wordLen === 0 ? !/[A-Za-z_]/.test(c) : !/[A-Za-z0-9_]/.test(c)) wordIdentOk = false;
    }
    if (wordFuncOk && CASE_FUNC_BAD_CHAR_RE.test(c)) wordFuncOk = false;
    wordLen += 1;
    inWord = true;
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
// 9.10 第 29 条(用户 2026-12-05 选「只认标准写法」,取代第 26 条的通用 heredoc 正文剔除:通用剔除要与 shell 的真实解析逐处对齐、
// 难以穷尽,曾把 $[1<<X] 这类算术里的 << 当成 heredoc、剔掉其后真正会执行的命令)。「接受编辑」档执行前检查里,heredoc 只认一种
// 标准的多行提交说明写法。整条命令恰好三部分:
//   第一行 <前缀>"$(cat <<'D',随后换行;cat 与 <<、<< 与 ' 之间以及 'D' 之后只许空格或制表符;D 由字母、数字、下划线组成,不以数字开头;
//   正文是第一行之后、第一处恰好等于 D 的行之前的所有行,按字面,不检查内容;
//   收尾是 D 那一行之后紧接的 )"<后缀>,而且是最后一行。
// 前缀不能为空;前缀与后缀只能由空格、普通字符(字母、数字、_ - . / : = @ + ,)和简单引号串组成:单引号串里不含 ',双引号串里不含
// " $ 反引号 反斜杠 !;前缀与后缀不含控制字符(制表符、换行同样不行),整条命令不含回车。
// 第 30 条(第二次安全复审)再收紧两处:
//   a 正文里任何以 D 开头但不等于 D 的行(如 EOF)"; rm -rf build; : "、EOFX; rm build.log ))都判为非标准写法 —— bash 4.x–5.x 在命令替换里
//     遇到 D) 这类行会同时结束 heredoc 与命令替换,其后的命令在顶层执行(Windows 上命令行用的 Git Bash 即这类版本,发版前兼容审查实跑);
//   b 前缀的第一个词只能是 git 或 gh(前面可有空格,后面必须是空格),其余命令即使形状相同也不算标准写法 —— bash -c、eval、sed 这类
//     命令会把正文当代码执行,换成占位串后判定就看不见正文了。(b 由下面第 31 条 a 项收紧取代)
// 第 31 条 a 项(提交 c61676cd3 后插件的自动安全检查报出,主会话用探针核实):前缀只认两种,其余一律不算标准写法 ——
//   git 后面紧跟 commit 或 tag(中间不许有 -c、-C、--config-env 这类全局选项);gh 后面紧跟 pr 或 issue,再紧跟 create、comment、edit 之一。
//   子命令之后任意个词,每个词由普通字符与简单引号串组成(规则同上);最后一个词是消息选项(git:-m、--message;gh:-b、--body、-t、
//   --title),其后恰好一个空格、紧接 "$(cat <<'D'。开头可有空格,词之间可有多个空格。理由:git -c alias.x=<正文> x、
//   git bisect run bash -lc -m <正文>、git submodule foreach sh -c -m <正文> 都把正文当命令执行,只看首词挡不住;
//   正文只作提交说明、标签说明、PR / issue 的正文与标题时才是数据。
// 是标准写法时返回把 "$(cat <<'D' 起到 )" 止这一段换成占位双引号串之后的文本,不是返回 null。
// 已知局限(第 29 条 d 项):/bin/bash 3.2 解析 $(…) 时不认 heredoc,正文里落单的 ) 会提前结束命令替换(实测),命令行原生与主分支本来就有。
const CANON_HEREDOC_FIRST_LINE = /^(.*)"\$\(cat[ \t]*<<[ \t]*'([A-Za-z_][A-Za-z0-9_]*)'[ \t]*$/;
// 普通字符、单引号串(不含 '、控制字符)、双引号串(不含 " $ 反引号 反斜杠 ! 与控制字符):后缀与前缀的词共用这一份
const CANON_HEREDOC_ATOM = "[A-Za-z0-9_\\-.\\/:=@+,]|'[^'\\p{Cc}]*'|\"[^\"$`\\\\!\\p{Cc}]*\"";
const CANON_HEREDOC_PLAIN = new RegExp(`^(?: |${CANON_HEREDOC_ATOM})*$`, 'u');
const CANON_HEREDOC_WORDS = `(?: +(?:${CANON_HEREDOC_ATOM})+)*`; // 空格隔开的任意个词;词里引号外没有空格,切法唯一,匹配是线性时间
const CANON_HEREDOC_PREFIX = new RegExp(`^ *(?:git +(?:commit|tag)${CANON_HEREDOC_WORDS} +(?:-m|--message)`
  + `|gh +(?:pr|issue) +(?:create|comment|edit)${CANON_HEREDOC_WORDS} +(?:-b|--body|-t|--title)) $`, 'u'); // 第 31 条 a 项
const CANON_HEREDOC_PLACEHOLDER = '"HEREDOC_BODY"';
export function canonicalHeredocText(cmd) {
  if (cmd.includes('\r')) return null;
  const firstEnd = cmd.indexOf('\n');
  if (firstEnd < 0) return null;
  const head = CANON_HEREDOC_FIRST_LINE.exec(cmd.slice(0, firstEnd));
  if (!head) return null;
  const [, prefix, delim] = head;
  let i = firstEnd + 1;
  for (;;) { // 正文到第一处恰好等于 D 的行为止;找不到 D 行,或 D 行之后没有换行(没有收尾行),都不是标准写法
    const j = cmd.indexOf('\n', i);
    if (j < 0) return null;
    const line = cmd.slice(i, j);
    i = j + 1;
    if (line === delim) break;
    if (line.startsWith(delim)) return null; // 第 30 条 a 项:以 D 开头但不等于 D 的行
  }
  const closing = cmd.slice(i);
  if (!closing.startsWith(')"')) return null;
  const suffix = closing.slice(2);
  // 前缀只认 git commit / git tag、gh pr|issue create|comment|edit,最后一个词是消息选项(第 31 条 a 项;空前缀过不了这条)
  if (!CANON_HEREDOC_PREFIX.test(prefix) || !CANON_HEREDOC_PLAIN.test(suffix)) return null;
  return prefix + CANON_HEREDOC_PLACEHOLDER + suffix;
}
// heredoc 运算符(建议 1 十六轮):与 matchHeredocOp / skipLineContinuations 保持单一事实源,
// 连续(可跨 \<LF> 续行)的 '<' 恰好 2 个(heredoc)或 >=4 个(未知写法)返回 true;恰好 3 个(含跨续行 <\<LF><\<LF><)为 here-string 返回 false。
function hasHeredocOp(cmd) {
  const n = cmd.length;
  for (let i = 0; i < n;) {
    if (cmd[i] !== '<') { i += 1; continue; }
    let count = 1;
    let p = skipLineContinuations(cmd, i + 1);
    while (p < n && cmd[p] === '<') {
      count += 1;
      p = skipLineContinuations(cmd, p + 1);
    }
    if (count === 2 || count >= 4) return true;
    i = p;
  }
  return false;
}
// 致命 2(十六轮) + 致命 1(十七轮):扫描旧式算术展开 $[...](start 在 '[' 之后);含单/双引号、<<、$(、` 或未闭合一律返回 -1 fail-closed。
function scanOldArithBracket(cmd, start) {
  const n = cmd.length;
  let depth = 1;
  for (let k = start; k < n;) {
    const ch = cmd[k];
    if (ch === '\\') { k += 2; continue; }
    if (ch === "'" || ch === '"') return -1;
    if (ch === '<' && matchHeredocOp(cmd, k) >= 0) return -1;
    if (ch === '`') return -1;
    if (ch === '$') {
      const j = skipLineContinuations(cmd, k + 1);
      if (cmd[j] === '(' || cmd[j] === '{') return -1;
      if (cmd[j] === '[') { depth += 1; k = j + 1; continue; }
      k += 1;
      continue;
    }
    if (ch === '[') { depth += 1; k += 1; continue; }
    if (ch === ']') {
      depth -= 1;
      if (depth === 0) return k;
      k += 1;
      continue;
    }
    k += 1;
  }
  return -1;
}
// 致命 2(十七轮):判定 words 是否为可后接 ((...)) 算术命令的复合前导词链(KEYWORD_PREFIXES、for、time [-p|--]、coproc [NAME]、function NAME)。
function isArithCmdLeadWords(words) {
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx];
    if (KEYWORD_PREFIXES.has(w) || w === 'for') { idx += 1; continue; }
    if (w === 'time') {
      idx += 1;
      if (idx < words.length && (words[idx] === '-p' || words[idx] === '--')) idx += 1;
      continue;
    }
    if (w === 'coproc') {
      idx += 1;
      if (
        idx < words.length
        && !KEYWORD_PREFIXES.has(words[idx])
        && words[idx] !== 'for' && words[idx] !== 'time' && words[idx] !== 'coproc' && words[idx] !== 'function'
        && /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[idx])
      ) {
        idx += 1;
      }
      continue;
    }
    if (w === 'function') {
      idx += 1;
      if (idx < words.length && !CASE_FUNC_BAD_CHAR_RE.test(words[idx])) idx += 1;
      continue;
    }
    return false;
  }
  return true;
}
// 致命 2(十六/十八轮) + 重要 1(十八轮):扫描 ((...)) 算术命令(start 在第二个 '(' 之后),接入共享 budget 防 O(n^2);
// 遇 $'、非简单 ${...} 或双引号内展开/反引号直接 fail-closed;遇单 ')' 提前闭合(嵌套子 shell 如 ((echo a); echo b))返回 { kind: 'subshell' } 退回逐字符检查。
function scanArithCommand(cmd, start, budget) {
  const n = cmd.length;
  let depth = 1;
  let hasUnsafe = false;
  for (let k = start; k < n;) {
    if (budget) {
      budget.left -= 1;
      if (budget.left < 0) return { kind: 'arith', end: -1 };
    }
    const ch = cmd[k];
    if (ch === '\\') { k += 2; continue; }
    if (ch === "'") {
      hasUnsafe = true;
      const end = cmd.indexOf("'", k + 1);
      if (end < 0) return { kind: 'arith', end: -1 };
      if (budget) {
        budget.left -= (end - k);
        if (budget.left < 0) return { kind: 'arith', end: -1 };
      }
      k = end + 1;
      continue;
    }
    if (ch === '"') {
      hasUnsafe = true;
      let q = k + 1;
      let closed = false;
      while (q < n) {
        if (budget) {
          budget.left -= 1;
          if (budget.left < 0) return { kind: 'arith', end: -1 };
        }
        if (cmd[q] === '\\') { q += 2; continue; }
        if (cmd[q] === '`') return { kind: 'arith', end: -1 };
        if (cmd[q] === '$') {
          const dj = skipLineContinuations(cmd, q + 1);
          if (cmd[dj] === '{' || cmd[dj] === '(' || cmd[dj] === '[') return { kind: 'arith', end: -1 };
        }
        if (cmd[q] === '"') { closed = true; q += 1; break; }
        q += 1;
      }
      if (!closed) return { kind: 'arith', end: -1 };
      k = q;
      continue;
    }
    if (ch === '<' && matchHeredocOp(cmd, k) >= 0) {
      hasUnsafe = true;
      k = matchHeredocOp(cmd, k);
      continue;
    }
    if (ch === '`') {
      hasUnsafe = true;
      const end = closeQuoted(cmd, k + 1, '`');
      if (end < 0) return { kind: 'arith', end: -1 };
      if (budget) {
        budget.left -= (end - k);
        if (budget.left < 0) return { kind: 'arith', end: -1 };
      }
      k = end + 1;
      continue;
    }
    if (ch === '$') {
      const j = skipLineContinuations(cmd, k + 1);
      if (cmd[j] === "'" || cmd[j] === '[') return { kind: 'arith', end: -1 };
      if (cmd[j] === '{') {
        let q = j + 1;
        while (q < n && /[A-Za-z0-9_]/.test(cmd[q])) {
          if (budget) {
            budget.left -= 1;
            if (budget.left < 0) return { kind: 'arith', end: -1 };
          }
          q += 1;
        }
        if (q >= n || cmd[q] !== '}') return { kind: 'arith', end: -1 };
        k = q + 1;
        continue;
      }
      if (cmd[j] === '(') {
        hasUnsafe = true;
        const subClose = closeParen(cmd, j + 1);
        if (subClose < 0) return { kind: 'arith', end: -1 };
        if (budget) {
          budget.left -= (subClose - j);
          if (budget.left < 0) return { kind: 'arith', end: -1 };
        }
        k = subClose + 1;
        continue;
      }
      k += 1;
      continue;
    }
    if (ch === '(') { depth += 1; k += 1; continue; }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        const nextParen = skipLineContinuations(cmd, k + 1);
        if (cmd[nextParen] === ')') {
          return { kind: 'arith', end: hasUnsafe ? -1 : nextParen };
        }
        return { kind: 'subshell', end: -1 };
      }
      k += 1;
      continue;
    }
    k += 1;
  }
  return { kind: 'arith', end: -1 };
}
// i 处若开始命令替换($(…)、$((…))、反引号,支持 $ 与 ( / (( 之间插入 \<LF> 续行),里面的命令按同样规则查。
// 返回替换结束位置;要确认或不配对返回 -1;不是替换返回 null。
const ARITH_SUBST_RE = /\$(?:\\\n)*[([]|`/;
function substitutionEnd(cmd, i, depth, inDoubleQuote = false) {
  if (cmd[i] === '$') {
    const j = skipLineContinuations(cmd, i + 1);
    if (cmd[j] === '(') {
      const closeOuter = closeParen(cmd, j + 1);
      if (closeOuter < 0) return -1;
      const k = skipLineContinuations(cmd, j + 1);
      if (cmd[k] === '(') {
        const closeInner = closeParen(cmd, k + 1);
        if (closeInner >= 0 && skipLineContinuations(cmd, closeInner + 1) === closeOuter) {
          const inner = cmd.slice(k + 1, closeInner);
          return ARITH_SUBST_RE.test(inner) ? -1 : closeOuter; // 真算术展开:里面没有命令替换就放过
        }
      }
      const inner = cmd.slice(j + 1, closeOuter);
      return depth >= MAX_INLINE_DEPTH || commandUnclear(inner, depth + 1) ? -1 : closeOuter;
    }
    return null;
  }
  if (cmd[i] === '`') {
    const j = closeQuoted(cmd, i + 1, '`');
    if (j < 0) return -1;
    // 致命 2(五轮):双引号内反引号需同步反转义 \"
    const re = inDoubleQuote ? /\\(\n|[`\\$"])/g : /\\(\n|[`\\$])/g;
    const unescaped = cmd.slice(i + 1, j).replace(re, (_, g) => (g === '\n' ? '' : g));
    return depth >= MAX_INLINE_DEPTH || commandUnclear(unescaped, depth + 1) ? -1 : j;
  }
  return null;
}
// 双引号串(start 在开引号之后):用显式栈跟踪 ${...} 内嵌双引号(I3),返回 { end, hasSubst };不配对或里面的命令替换要确认返回 { end: -1, hasSubst }。
function scanDouble(cmd, start, depth) {
  let hasSubst = false;
  const dstack = ['dquote'];
  for (let i = start; i < cmd.length; i += 1) {
    const c = cmd[i];
    const top = dstack[dstack.length - 1];
    if (c === '\\') { i += 1; continue; }
    if (top === 'dquote') {
      if (c === '"') {
        dstack.pop();
        if (dstack.length === 0) return { end: i, hasSubst };
        continue;
      }
      if (c === '$') {
        const j = skipLineContinuations(cmd, i + 1);
        if (cmd[j] === '(') {
          hasSubst = true;
          const subEnd = substitutionEnd(cmd, i, depth);
          if (subEnd === -1) return { end: -1, hasSubst };
          if (subEnd !== null) i = subEnd;
          continue;
        }
        if (cmd[j] === '[') {
          const arEnd = scanOldArithBracket(cmd, j + 1);
          if (arEnd < 0) return { end: -1, hasSubst };
          i = arEnd;
          continue;
        }
        if (cmd[j] === '{') { dstack.push('brace'); i = j; continue; }
        continue;
      }
      if (c === '`') {
        hasSubst = true;
        const subEnd = substitutionEnd(cmd, i, depth, true);
        if (subEnd === -1) return { end: -1, hasSubst };
        if (subEnd !== null) i = subEnd;
      }
      continue;
    }
    // 'brace':允许内嵌双引号与嵌套 ${...},单引号按字面字符不开启 squote
    if (c === '"') { dstack.push('dquote'); continue; }
    if (c === '$') {
      const j = skipLineContinuations(cmd, i + 1);
      if (cmd[j] === '(') {
        hasSubst = true;
        const subEnd = substitutionEnd(cmd, i, depth);
        if (subEnd === -1) return { end: -1, hasSubst };
        if (subEnd !== null) i = subEnd;
        continue;
      }
      if (cmd[j] === '[') {
        const arEnd = scanOldArithBracket(cmd, j + 1);
        if (arEnd < 0) return { end: -1, hasSubst };
        i = arEnd;
        continue;
      }
      if (cmd[j] === '{') { dstack.push('brace'); i = j; continue; }
      continue;
    }
    if (c === '`') {
      hasSubst = true;
      const subEnd = substitutionEnd(cmd, i, depth, true);
      if (subEnd === -1) return { end: -1, hasSubst };
      if (subEnd !== null) i = subEnd;
      continue;
    }
    if (c === '}') { dstack.pop(); continue; }
  }
  return { end: -1, hasSubst };
}
// 致命 1:顶层 ${...} 参数展开完整扫描(start 在 '{' 之后),帧内禁止 '#' 触发注释,不压裸 '{',同步检查引号/转义/嵌套展开与命令替换。
function scanBraceExpansion(cmd, start, depth, nestDepth = 0) {
  if (nestDepth > MAX_PAREN_NEST_DEPTH) return { end: -1, hasSubst: false };
  let hasSubst = false;
  let braceDepth = 1;
  for (let i = start; i < cmd.length; i += 1) {
    const c = cmd[i];
    if (c === '\\') { i += 1; continue; }
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      if (j < 0) return { end: -1, hasSubst };
      i = j;
      continue;
    }
    if (c === '"') {
      const res = scanDouble(cmd, i + 1, depth);
      if (res.hasSubst) hasSubst = true;
      if (res.end < 0) return { end: -1, hasSubst };
      i = res.end;
      continue;
    }
    if (c === '`') {
      hasSubst = true;
      const subEnd = substitutionEnd(cmd, i, depth);
      if (subEnd === -1) return { end: -1, hasSubst };
      if (subEnd !== null) i = subEnd;
      continue;
    }
    if (c === '$') {
      const j = skipLineContinuations(cmd, i + 1);
      if (cmd[j] === "'") {
        const end = closeQuoted(cmd, j + 1, "'");
        if (end < 0) return { end: -1, hasSubst };
        i = end;
        continue;
      }
      if (cmd[j] === '"') {
        const res = scanDouble(cmd, j + 1, depth);
        if (res.hasSubst) hasSubst = true;
        if (res.end < 0) return { end: -1, hasSubst };
        i = res.end;
        continue;
      }
      if (cmd[j] === '(') {
        hasSubst = true;
        const subEnd = substitutionEnd(cmd, i, depth);
        if (subEnd === -1) return { end: -1, hasSubst };
        if (subEnd !== null) i = subEnd;
        continue;
      }
      if (cmd[j] === '[') {
        const arEnd = scanOldArithBracket(cmd, j + 1);
        if (arEnd < 0) return { end: -1, hasSubst };
        i = arEnd;
        continue;
      }
      if (cmd[j] === '{') {
        braceDepth += 1;
        i = j;
        continue;
      }
      continue;
    }
    if (c === '}' && --braceDepth === 0) return { end: i, hasSubst };
  }
  return { end: -1, hasSubst };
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
  return commandUnclear(parts.join(' '), depth + 1);
}
// 一段简单命令的词(重定向目标已去掉):剥前缀后看命令词。
function simpleCommandUnclear(words, depth) {
  const n = words.length;
  let i = 0;
  for (;;) {
    while (i < n && (ASSIGNMENT_WORD.test(words[i]) || KEYWORD_PREFIXES.has(words[i]))) i += 1;
    if (i >= n) return false;
    const runnerName = words[i].slice(words[i].lastIndexOf('/') + 1); // 复审重要 2:/usr/bin/env 按 env 查
    const runner = Object.hasOwn(RUNNER_OPTS, runnerName) ? RUNNER_OPTS[runnerName] : null;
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
  if (name === 'rm' || name === 'rmdir' || name === 'unlink') return true;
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
// 单引号串与带引号结束词的 heredoc 正文里的 $( 不执行,不算。(第 26 条的通用剔除已按第 29 条撤掉,这里回到 20d 的判定;
// 「接受编辑」档执行前检查只对标准写法换占位后再查,见 canonicalHeredocText。)
function commandUnclear(cmd, depth) {
  const n = cmd.length;
  let words = []; let cur = ''; let inWord = false; let target = false; let pending = [];
  let sawSubst = false; let sawHeredoc = false;
  const arithBudget = { left: n * 2 + 64 };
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
    else if (c === '"') {
      const res = scanDouble(cmd, i + 1, depth);
      end = res.end;
      if (res.hasSubst) sawSubst = true;
    } else if (c === '\\') {
      if (cmd[i + 1] === '\n') { i += 2; continue; }
      end = Math.min(i + 1, n - 1);
    } else if (c === '<' || c === '>') {
      const j = skipLineContinuations(cmd, i + 1);
      if (cmd[j] === '(') {
        end = closeParen(cmd, j + 1);
        if (end >= 0 && (depth >= MAX_INLINE_DEPTH || commandUnclear(cmd.slice(j + 1, end), depth + 1))) return true;
      }
    } else if (c === '$') {
      const j = skipLineContinuations(cmd, i + 1);
      if (cmd[j] === "'") end = closeQuoted(cmd, j + 1, "'");
      else if (cmd[j] === '"') {
        const res = scanDouble(cmd, j + 1, depth);
        end = res.end;
        if (res.hasSubst) sawSubst = true;
      } else if (cmd[j] === '{') {
        const res = scanBraceExpansion(cmd, j + 1, depth);
        end = res.end;
        if (res.hasSubst) sawSubst = true;
      } else if (cmd[j] === '(') {
        sawSubst = true;
        end = substitutionEnd(cmd, i, depth);
      } else if (cmd[j] === '[') {
        end = scanOldArithBracket(cmd, j + 1);
      }
    } else if (c === '`') {
      sawSubst = true;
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
      if (c === '<') {
        const hdOpEnd = matchHeredocOp(cmd, i);
        if (hdOpEnd >= 0) {
          sawHeredoc = true;
          if (sawSubst) return true;
          const hd = readHeredocDelimiter(cmd, hdOpEnd); if (!hd) return true; pending.push(hd); i = hd.next; continue;
        }
        const p2 = skipLineContinuations(cmd, i + 1);
        if (cmd[p2] === '<') {
          const p3 = skipLineContinuations(cmd, p2 + 1);
          if (cmd[p3] === '<') { i = p3 + 1; target = true; continue; }
        }
      }
      let k = i + 1;
      while (k < n && k < i + 3 && '<>&|'.includes(cmd[k])) k += 1;
      if (cmd[k - 1] === '&' && /[\d-]/.test(cmd[k] || '')) { while (k < n && /[\d-]/.test(cmd[k])) k += 1; i = k; continue; }
      i = k; target = true; continue;
    }
    if (c === '(' && ((!inWord && isArithCmdLeadWords(words)) || (inWord && cur === 'for' && !target && isArithCmdLeadWords(words)))) {
      const p2 = skipLineContinuations(cmd, i + 1);
      if (cmd[p2] === '(') {
        const ar = scanArithCommand(cmd, p2 + 1, arithBudget);
        if (ar.kind === 'arith') {
          if (ar.end < 0) return true;
          if (endCommand()) return true;
          i = ar.end + 1;
          continue;
        }
      }
    }
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')') { if (endCommand()) return true; i += 1; continue; }
    cur += c; inWord = true; i += 1;
  }
  return endCommand();
}

/** Bash 命令里有没有认不准的命令词(规则见本节开头);解析出错按认不准。 */
export function bashCommandUnclear(cmd) {
  if (typeof cmd !== 'string') return true;
  try { return commandUnclear(cmd, 0); } catch { return true; }
}

// ── r344: 原生子代理派出审批共用纯函数（零 Node 依赖，前后端共用） ─────────────────
export const SUBAGENT_SPAWN_TOOLS = new Set(['Agent', 'Task']);
export function isSubagentSpawnTool(toolName) {
  return typeof toolName === 'string' && SUBAGENT_SPAWN_TOOLS.has(toolName);
}

export const SUBAGENT_MODEL_TIERS = Object.freeze(['sonnet', 'opus', 'haiku', 'fable']);
export const SUBAGENT_MODEL_TIER_SET = new Set(SUBAGENT_MODEL_TIERS);
export const SUBAGENT_EFFORT_SET = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
export const SUBAGENT_ISOLATION_SET = new Set(['worktree', 'remote']);

export const HOOK_REASON_SUBAGENT_SPAWN = '派子代理前先询问我：需用户确认后再派出子代理';
export const HOOK_REASON_SUBAGENT_DONT_ASK = '当前为不打扰模式，已禁止派出子代理';

/**
 * 规范化子代理模型覆写参数：
 * - undefined → 沿用原入参 model（keep）
 * - null / "" → 删除 model 键跟随默认（inherit）
 * - 封闭四档枚举 sonnet / opus / haiku / fable → 覆写为对应档位（tier）
 * - 其余任意值 → 非法（ok: false）
 */
export function normalizeSubagentModelChoice(val) {
  if (val === undefined) return { ok: true, mode: 'keep' };
  if (val === null || val === '') return { ok: true, mode: 'inherit' };
  if (typeof val === 'string' && SUBAGENT_MODEL_TIER_SET.has(val)) {
    return { ok: true, mode: 'tier', tier: val };
  }
  return { ok: false };
}

function matchGlobNoBacktrack(pattern, text) {
  if (pattern === '*') return true;
  const parts = pattern.split('*');
  if (parts.length === 1) return text === pattern;
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (first && !text.startsWith(first)) return false;
  if (last && (!text.endsWith(last) || text.length < first.length + last.length)) return false;
  let pos = first.length;
  const endLimit = text.length - last.length;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const seg = parts[i];
    if (!seg) continue;
    const idx = text.indexOf(seg, pos);
    if (idx < 0 || idx + seg.length > endLimit) return false;
    pos = idx + seg.length;
  }
  return true;
}

/**
 * 校验 permissions.ask 规则数组是否命中本次子代理派出调用。
 * 支持粗粒度（Agent / Task / Agent(*) / Agent(*:*) / Agent(:*)）与细粒度：
 *   - 尾随 `:*` 同时匹配 `target === stem` 与 `target.startsWith(`${stem}:`)`（如 Agent(my-plugin:*) 命中 my-plugin:reviewer）；
 *   - 尾随 ` *` 同时匹配 `target === stem` 与 `target.startsWith(`${stem} `)`（如 Agent(Explore *)）；
 *   - 任意位置 `*` 采用无回溯线性分段 `indexOf` 匹配（杜绝 ReDoS）。
 */
export function matchesSubagentAskRule(askRules, toolName, subagentType) {
  if (!Array.isArray(askRules) || !isSubagentSpawnTool(toolName)) return false;
  const target = String(subagentType || '').trim().toLowerCase();
  for (const raw of askRules) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed === 'Agent' || trimmed === 'Task') return true;
    const m = trimmed.match(/^(?:Agent|Task)\(([^)]+)\)$/);
    if (!m) continue;
    const rawInner = m[1].trim().toLowerCase();
    if (rawInner === '' || rawInner === '*' || rawInner === ':*' || rawInner === '*:*') return true;
    if (rawInner.endsWith(':*')) {
      const stem = rawInner.slice(0, -2);
      if (stem === '' || stem === '*') return true;
      if (target === stem || target.startsWith(`${stem}:`)) return true;
      if (stem.includes('*') && (matchGlobNoBacktrack(stem, target) || matchGlobNoBacktrack(`${stem}:*`, target))) return true;
      continue;
    }
    if (rawInner.endsWith(' *')) {
      const stem = rawInner.slice(0, -2);
      if (stem === '' || stem === '*') return true;
      if (target === stem || target.startsWith(`${stem} `)) return true;
      if (stem.includes('*') && (matchGlobNoBacktrack(stem, target) || matchGlobNoBacktrack(`${stem} *`, target))) return true;
      continue;
    }
    if (rawInner.includes('*')) {
      if (matchGlobNoBacktrack(rawInner, target)) return true;
      continue;
    }
    if (rawInner === target) return true;
  }
  return false;
}

const SUBAGENT_ESC = String.fromCharCode(27);
const SUBAGENT_BEL = String.fromCharCode(7);
const SUBAGENT_ANSI_OSC_RE = new RegExp(`${SUBAGENT_ESC}\\][^${SUBAGENT_BEL}${SUBAGENT_ESC}]*(?:${SUBAGENT_BEL}|${SUBAGENT_ESC}\\\\)`, 'g');
const SUBAGENT_ANSI_OSC_UNTERM_RE = new RegExp(`${SUBAGENT_ESC}\\][^${SUBAGENT_BEL}${SUBAGENT_ESC}]*$`, 'g');
const SUBAGENT_ANSI_CSI_RE = new RegExp(`${SUBAGENT_ESC}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const SUBAGENT_ANSI_OTHER_ESC_RE = new RegExp(`${SUBAGENT_ESC}[@-Z\\\\-_]`, 'g');
const SUBAGENT_BARE_ESC_RE = new RegExp(SUBAGENT_ESC, 'g');
const SUBAGENT_BIDI_RE = new RegExp(
  `[${String.fromCharCode(0x202A)}-${String.fromCharCode(0x202E)}${String.fromCharCode(0x2066)}-${String.fromCharCode(0x2069)}${String.fromCharCode(0x200E)}${String.fromCharCode(0x200F)}${String.fromCharCode(0x061C)}]`,
  'g',
);
const SUBAGENT_CTRL_KEEP_NL_TAB_RE = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}-${String.fromCharCode(31)}${String.fromCharCode(127)}-${String.fromCharCode(159)}]`,
  'g',
);

/**
 * 清洗子代理展示文本与拒绝理由：剥除 ANSI 序列、不可见 C0/C1 控制符与 Unicode BiDi 方向覆盖字符。
 * preserveNewlines=true 时统一换行符为 \n 并保留 \n / \t；false 时折叠空白为单空格并 trim。
 */
export function sanitizeSubagentDisplayText(raw, { preserveNewlines = false, maxChars = 500 } = {}) {
  const input = typeof raw === 'string' ? raw : (raw == null ? '' : String(raw));
  let cleaned = input
    .replace(SUBAGENT_ANSI_OSC_RE, '')
    .replace(SUBAGENT_ANSI_OSC_UNTERM_RE, '')
    .replace(SUBAGENT_ANSI_CSI_RE, '')
    .replace(SUBAGENT_ANSI_OTHER_ESC_RE, '')
    .replace(SUBAGENT_BARE_ESC_RE, '')
    .replace(SUBAGENT_BIDI_RE, '');
  if (preserveNewlines) {
    cleaned = cleaned.replace(/\r\n?/g, '\n').replace(SUBAGENT_CTRL_KEEP_NL_TAB_RE, '');
  } else {
    cleaned = cleaned.replace(SUBAGENT_CTRL_KEEP_NL_TAB_RE, '').replace(/\s+/g, ' ').trim();
  }
  const totalChars = cleaned.length;
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 0;
  if (limit > 0 && totalChars > limit) {
    return { text: cleaned.slice(0, limit), truncated: true, totalChars };
  }
  return { text: cleaned, truncated: false, totalChars };
}
