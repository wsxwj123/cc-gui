// r222:分叉标题与进行中登记(侧栏分支按钮与消息级分叉共用)。
// 标题要在请求之前算好随请求发出:服务端让开发包把它写进新会话记录,随后 adoptFork 写偏好时用同一个值。
import { resolveLatestSessionTitle } from './sessionTitle.js';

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
