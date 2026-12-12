// r229(方案 1.4 第 5 项):按进程号结束一个进程及其子进程。
// chat.js 的 killProcessTree 要 ChildProcess 对象;开发包起的命令行只给进程号(onProcessSpawned),这里照它的写法另写一份按进程号的。
// Windows 不支持 POSIX 信号,只杀命令行本身会把它拉起的 MCP 服务器留在系统里,必须 taskkill /F /T(/T = 整树)。
// 其余平台 SIGTERM,5 秒后仍在就 SIGKILL;命令行的 stdio MCP 子进程在命令行退出、管道断开后自行退出(方案 E17)。
// 同步完成(退出任务的「结束子进程」阶段要求同步);platform / execFileSync / kill / setTimer 可注入,只为单测。
import { execFileSync } from 'node:child_process';

export const KILL_ESCALATE_MS = 5000;

/** 结束进程号为 pid 的进程(Windows 连同整个子进程树)。进程号不合法或信号发不出去返回 false。 */
export function killTreeByPid(pid, {
  platform = process.platform,
  execFileSync: run = execFileSync,
  kill = (p, sig) => process.kill(p, sig),
  setTimer = setTimeout,
} = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (platform === 'win32') {
    try {
      run('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
      return true;
    } catch { return false; }
  }
  try { kill(pid, 'SIGTERM'); } catch { return false; }
  const timer = setTimer(() => {
    // 先确认还在再发 SIGKILL(已退出则 kill(pid, 0) 抛错,不再发)
    try { kill(pid, 0); kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
  }, KILL_ESCALATE_MS);
  timer?.unref?.();
  return true;
}
