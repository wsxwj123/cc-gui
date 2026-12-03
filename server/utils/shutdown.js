// r223(接口 3.5、3.11):后端统一的结束信号处理。收到 SIGTERM / SIGINT:先并行跑登记的「释放」任务(整体最多 1500 毫秒),
// 再按登记先后跑「结束子进程」任务,然后以退出码 0 退出;释放进行中再收到信号 → 不再等释放,直接做后两步。
// 之前 routes/terminal.js、routes/remote-control.js 各自 process.once(信号) 里同步 process.exit(0),别的异步处理(撤回排着的消息)
// 来不及跑;现在它们向这里登记「结束子进程」任务,信号处理只在 server/index.js 启动时装这一处。
// 「结束子进程」任务须同步完成(返回值不等):它们之后紧接着就退出进程。

export const RELEASE_DEADLINE_MS = 1500;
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

let installed = false;
/** 装 SIGTERM / SIGINT 处理:跑 runShutdown 后以退出码 0 退出。用 process.on(不是 once),释放进行中的第二个信号也由这里接住。 */
export function installShutdownSignals() {
  if (installed) return;
  installed = true;
  const exitClean = () => process.exit(0);
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => { runShutdown().then(exitClean, exitClean); });
  }
}
