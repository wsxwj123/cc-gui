// r223(接口 3.5、3.11):后端统一的结束信号处理。收到 SIGTERM / SIGINT:先并行跑登记的「释放」任务(整体最多 1500 毫秒),
// 再按登记先后跑「结束子进程」任务,然后以退出码 0 退出;释放进行中再收到信号 → 不再等释放,直接做后两步。
// 之前 routes/terminal.js、routes/remote-control.js 各自 process.once(信号) 里同步 process.exit(0),别的异步处理(撤回排着的消息)
// 来不及跑;现在它们向这里登记「结束子进程」任务,信号处理只在 server/index.js 启动时装这一处。
// 「结束子进程」任务须同步完成(返回值不等):它们之后紧接着就退出进程。

export const RELEASE_DEADLINE_MS = 1500;
// r263(R248-2):应用内重启(POST /api/restart)在 watchdog 模式下的专属退出码。
// 守护脚本仅对退出码 75 或运行满 30s 复位退避,其余 <30s 退出(含 SIGTERM/SIGINT 的 0)均指数退避。
export const RESTART_EXIT_CODE = 75;
const PHASES = new Set(['release', 'kill']);
const tasks = { release: [], kill: [] };
let running = null; // 第一次 runShutdown 的 Promise;之后再调用都返回它
let cutRelease = null; // 释放阶段还在等时有值:调用它立即结束等待

/** 登记一个退出任务。phase:'release'(可返回 Promise,与其他释放任务并行、受总时限约束)或 'kill'(同步,按登记先后)。 */
export function registerShutdownTask(name, fn, { phase } = {}) {
  if (typeof fn !== 'function') throw new TypeError('退出任务必须是函数');
  if (!PHASES.has(phase)) throw new TypeError(`退出任务的阶段只能是 release 或 kill,收到 ${String(phase)}`);
  tasks[phase].push({ name: String(name || phase), fn });
}

const errText = (e) => (e && typeof e.message === 'string' ? e.message : String(e));

// 并行跑全部释放任务,全部有结果或到 deadlineMs 即结束;任务同步抛错、被拒只记日志。
function releasePhase(deadlineMs) {
  return new Promise((resolve) => {
    let timer = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      cutRelease = null;
      clearTimeout(timer);
      resolve();
    };
    cutRelease = finish;
    timer = setTimeout(finish, deadlineMs);
    const runs = tasks.release.map(({ name, fn }) => {
      let ret;
      try { ret = fn(); } catch (e) { ret = Promise.reject(e); }
      return Promise.resolve(ret).catch((e) => { console.error(`[shutdown] ${name} failed: ${errText(e)}`); });
    });
    Promise.all(runs).then(finish);
  });
}

/**
 * 按接口 3.5 的顺序跑完退出任务(不调用 process.exit,供单测与 installShutdownSignals 用):释放任务并行、整体最多 deadlineMs;
 * 之后同步跑结束子进程任务。已在跑时再调用 → 不再等释放任务(直接进结束子进程那一步),返回同一个 Promise。不会拒绝。
 */
export function runShutdown({ deadlineMs = RELEASE_DEADLINE_MS } = {}) {
  if (running) {
    if (cutRelease) cutRelease();
    return running;
  }
  const limit = Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs : 0;
  running = releasePhase(limit).then(() => {
    for (const { name, fn } of tasks.kill) {
      try { fn(); } catch (e) { console.error(`[shutdown] ${name} failed: ${errText(e)}`); }
    }
  });
  return running;
}

// 开发包 @anthropic-ai/claude-agent-sdk(0.3.318 核对过)第一次起命令行进程时给 process 挂一个 exit 监听,源码为
// `()=>this.killAll()`(所在类另有 reset(){process.off("exit",…)}):进程退出时向它起的、还没结束的每个命令行进程发 SIGTERM
// (Windows 上改为关 stdin),在跑的那一轮随之中断。接口 3.5 ① 要求结束信号退出时不中断在跑的回合、不关输入、不结束命令行进程,
// 第二批第 23 条收窄为只有 SIGTERM(外壳退出应用、自动更新后重启)在 process.exit 之前摘掉这一个监听:命令行成为孤儿,把手上这一轮
// 跑完(与改动前外壳强制结束后端时一样);SIGINT(开发时 Ctrl+C、外壳替换版本不符的旧后端)不摘,命令行随后端一起结束(与改动前
// 相同,新后端的进程表里没有它们,留着就成了界面上停不掉的孤儿)。终端、远程控制等别的 exit 监听照常执行。开发包不导出这个追踪器,
// 只能按函数源码认;开发包升级后由单测 check-r223-sdk-exit-hook 提醒复核。
const SDK_EXIT_KILL_ALL_SOURCE = '()=>this.killAll()';

/** 是不是开发包结束命令行进程的那个 exit 监听:函数源码去掉空白后恰为 `()=>this.killAll()`。 */
export function isSdkExitKillAllListener(fn) {
  if (typeof fn !== 'function') return false;
  try {
    return Function.prototype.toString.call(fn).replace(/\s+/g, '') === SDK_EXIT_KILL_ALL_SOURCE;
  } catch {
    return false;
  }
}

/** 从 proc 的 exit 监听里摘掉开发包结束命令行进程的那一个(多份模块实例各一个时都摘),返回摘掉的个数。没找到记一行日志;不抛错。 */
export function detachSdkExitKillAll(proc = process) {
  try {
    const hits = proc.listeners('exit').filter(isSdkExitKillAllListener);
    for (const fn of hits) proc.off('exit', fn);
    if (!hits.length) console.warn('[shutdown] sdk exit hook not found (no CLI process started, or the SDK changed); exiting without detaching');
    return hits.length;
  } catch (e) {
    console.error(`[shutdown] detach sdk exit hook failed: ${errText(e)}`);
    return 0;
  }
}

let installed = false;
/**
 * 装 SIGTERM / SIGINT 处理:两种信号都先跑 runShutdown(撤回排着的 later 消息,再结束终端等子进程),然后以退出码 0 退出。
 * 只有 SIGTERM 在退出前摘掉开发包结束命令行进程的 exit 监听(第二批第 23 条,见上);SIGINT 不摘。别处调用 process.exit 不受影响。
 * 用 process.on(不是 once),释放进行中的第二个信号也由这里接住;两种信号先后都到时,先到的那个决定摘不摘(它的退出先排上)。
 */
export function installShutdownSignals() {
  if (installed) return;
  installed = true;
  const exitAfterDetach = () => { detachSdkExitKillAll(); process.exit(0); };
  const exitPlain = () => { process.exit(0); };
  for (const sig of ['SIGTERM', 'SIGINT']) {
    const exitClean = sig === 'SIGTERM' ? exitAfterDetach : exitPlain;
    process.on(sig, () => { runShutdown().then(exitClean, exitClean); });
  }
}
