// r222:分叉子进程入口(由 fork-native.js 的 forkInChild 经 child_process.fork 起)。
// 收一条参数消息 → forkCore → 回一条结果消息 → 退出。路径全部由父进程算好传入;
// stdout 丢弃,stderr 由父进程收来判断是否内存不足。
import { forkCore } from './fork-native.js';

if (typeof process.send !== 'function') {
  console.error('fork-child: must be started by fork-native.js with an IPC channel');
  process.exit(2);
}

// 父进程(后端)没了 → IPC 断开 → 不再干活(残留的临时文件由下一次分叉按 10 分钟规则清掉)。
process.on('disconnect', () => process.exit(1));

process.once('message', async (params) => {
  let reply;
  try {
    reply = { ok: true, ...(await forkCore(params)) };
  } catch (e) {
    reply = { ok: false, code: e?.forkCode || 'FORK_SDK_ERROR', detail: String(e?.detail || e?.message || e).slice(0, 2000) };
  }
  process.send(reply, () => process.exit(0));
});
