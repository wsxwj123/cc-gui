// r229(方案 1.4 第 5 项):按进程号结束一个进程及其子进程。
// chat.js 的 killProcessTree 要 ChildProcess 对象;开发包起的命令行只给进程号(onProcessSpawned),这里照它的写法另写一份按进程号的。
// Windows 不支持 POSIX 信号,只杀命令行本身会把它拉起的 MCP 服务器留在系统里,必须 taskkill /F /T(/T = 整树)。
// 其余平台 SIGTERM,5 秒后仍在就 SIGKILL;命令行的 stdio MCP 子进程在命令行退出、管道断开后自行退出(方案 E17)。
// 同步完成(退出任务的「结束子进程」阶段要求同步);platform / execFileSync / kill / setTimer 可注入,只为单测。
import { execFileSync, spawn } from 'node:child_process';
import { taskkillExePath } from './win-cmd.js';

export const KILL_ESCALATE_MS = 5000;
export const ASYNC_KILL_ESCALATE_MS = 2000;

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

/**
 * r345: 跨平台异步回收进程树（在线请求路径超时/断流专用）。
 * Windows 严禁同步 execFileSync('taskkill')，走异步 spawn(taskkillExePath(env), ['/pid', pid, '/T', '/F'])；
 * POSIX 优先按负 pid 进程组发 SIGTERM（回退单 pid），轮询并在 escalateMs 后升级 SIGKILL。
 */
export async function killTreeByPidAsync(pid, {
  env = process.env,
  platform = process.platform,
  spawnFn = spawn,
  kill = (p, sig) => process.kill(p, sig),
  escalateMs = ASYNC_KILL_ESCALATE_MS,
  pollMs = 60,
} = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (platform === 'win32') {
    const exe = taskkillExePath(env);
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      let child;
      try {
        child = spawnFn(exe, ['/pid', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } catch {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => done(true), Math.max(1000, escalateMs + 3000));
      timer?.unref?.();
      child?.once?.('error', () => done(false));
      child?.once?.('exit', () => done(true));
    });
  }

  let sentGroup = false;
  let sentSingle = false;
  try {
    kill(-pid, 'SIGTERM');
    sentGroup = true;
  } catch {
    try {
      kill(pid, 'SIGTERM');
      sentSingle = true;
    } catch {
      return false;
    }
  }

  const isAlive = () => {
    if (sentGroup) {
      try { kill(-pid, 0); return true; } catch { /* 组已清空 */ }
    }
    try { kill(pid, 0); return true; } catch { return false; }
  };

  const deadline = Date.now() + Math.max(0, escalateMs);
  while (Date.now() < deadline) {
    if (!isAlive()) return true;
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(10, deadline - Date.now()))));
  }

  if (isAlive()) {
    if (sentGroup) {
      try { kill(-pid, 'SIGKILL'); } catch { /* 已退出 */ }
    }
    if (sentSingle || sentGroup) {
      try { kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
    }
  }
  return true;
}
