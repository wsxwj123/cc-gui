// r222:分叉标题与进行中登记(侧栏分支按钮与消息级分叉共用)。
// 标题要在请求之前算好随请求发出:服务端让开发包把它写进新会话记录,随后 adoptFork 写偏好时用同一个值。
import { resolveLatestSessionTitle } from './sessionTitle.js';

// 分支正在运行的会话时的确认文案(侧栏分支按钮与消息级分叉共用)。
export const FORK_RUNNING_CONFIRM =
  '该会话正在运行。分支只复制当前已落盘的内容,正在进行的回合与子代理不会带入分支,也不会因分支而停止。确定分支?';

// 标题「<源标题>分支N」(自 App.jsx 的 adoptFork 原样搬来):洗掉已有分支后缀使分支的分支同族;
// N=现有自定义标题中同族最大+1。
// r194:源会话对象可能只有编号(从会话面板的消息上分叉,面板手里是从浮条打开的对象),
// 按编号取已加载列表里最新的那一项解析,与侧栏显示的名字一致。
export function forkTitleFor(st, srcSession) {
  const baseTitle = (resolveLatestSessionTitle(st, srcSession) || '会话')
    .slice(0, 60).trim().replace(/分支\d+$/, '').trim();
  const reBranch = new RegExp('^' + baseTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '分支(\\d+)$');
  let maxN = 0;
  for (const t of Object.values(st.customTitles)) {
    const m = reBranch.exec(t);
    if (m) maxN = Math.max(maxN, parseInt(m[1], 10));
  }
  return `${baseTitle}分支${maxN + 1}`;
}

// 同一源会话的分叉在进行中时,再点分叉直接忽略:两次请求会算出同一个「分支N」。
const forksInFlight = new Set();
export function beginFork(srcSessionId) {
  if (!srcSessionId || forksInFlight.has(srcSessionId)) return false;
  forksInFlight.add(srcSessionId);
  return true;
}
export function endFork(srcSessionId) {
  forksInFlight.delete(srcSessionId);
}

/**
 * r373: 判定当前访问态的分叉能力档位：
 * - 'disabled'：鉴权未就绪，或公网受限隧道（托管 standard / readonly-approve 与静态外置隧道）
 * - 'in-place-only'：局域网非隧道远程访问或托管 lan-parity 完整权限访问
 * - 'full'：本机回环访问（支持 Git Worktree 探测与二选一分叉弹窗）
 * 强制将 viaTunnel === true 置于 isLocal === true 之前，防止异常快照误放行。
 */
export function resolveForkAuthMode(remoteAuth) {
  if (!remoteAuth || remoteAuth.resolved !== true) return 'disabled';
  if (remoteAuth.viaTunnel === true) {
    return remoteAuth.accessProfile === 'lan-parity' ? 'in-place-only' : 'disabled';
  }
  if (remoteAuth.isLocal === true) return 'full';
  return 'in-place-only';
}

export function canForkByAuth(remoteAuth) {
  return resolveForkAuthMode(remoteAuth) !== 'disabled';
}

export function hasValidAbsoluteCwd(cwd) {
  if (typeof cwd !== 'string') return false;
  const trimmed = cwd.trim();
  if (!trimmed) return false;
  return trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed);
}
