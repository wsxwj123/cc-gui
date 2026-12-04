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
// 其余删除写法原生都询问(N1 实测)。只认命令位置:行首与 ; & | ( { $( 反引号 换行,以及 then / do / else / ! 之后,可带 sudo、env、
// command 等前缀与路径前缀;空白之后不算命令位置(echo rm、git rm 不命中)。
export const NATIVE_AUTO_DELETE = /(?:^|[;&|({`\n]|\$\(|\b(?:then|do|else)\s|!\s)\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*|env|sudo(?:\s+-\S+)*|command|exec|nohup|time)\s+)*\\?(?:\/\S*\/)?(?:rm|rmdir)(?=\s|$|[;&|)`])/i;
// PowerShell 工具(仅 Windows;输入字段没取到样本):命令里出现删除类 cmdlet 或别名即算。
export const PS_DELETE = /(?:^|[^\w-])(?:remove-item|ri|rm|rmdir|del|erase|rd)(?![\w-])/i;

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
  return toolName === 'Bash' ? NATIVE_AUTO_DELETE.test(cmd) : PS_DELETE.test(cmd);
}

/**
 * 「接受编辑」档执行前检查要拦下来问人的命令(钩子返回 ask):删除闭集与文件破坏项、PowerShell 删除动词、超长或形态未知的命令。
 * 危险命令清单的其余项不在这里(原生会询问,见上面 OTHER_DANGEROUS_BASH 的注释)。
 */
export function isHookConfirmCommand(toolName, input) {
  if (!COMMAND_TOOLS.has(toolName)) return false;
  const cmd = input?.command;
  if (typeof cmd !== 'string' || overLimit(cmd)) return true;
  if (FILE_DESTROY_BASH.test(cmd)) return true;
  return toolName === 'Bash' ? NATIVE_AUTO_DELETE.test(cmd) : PS_DELETE.test(cmd);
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
