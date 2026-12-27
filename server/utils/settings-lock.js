// r316: ~/.claude/settings.json 全局串行写锁（独立零依赖公共模块，供 settings.js 与 model-resolver.js 共用，杜绝循环依赖）。
let settingsWriteQueue = Promise.resolve();

export function withSettingsWriteLock(fn) {
  const run = settingsWriteQueue.then(fn, fn);
  settingsWriteQueue = run.catch(() => {});
  return run;
}
