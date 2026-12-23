// r300-automations 进程级墙钟偏移垫片（仅用于独立短命时间验证实例，不导入任何产品内部模块）。
// 当 R300_CLOCK_FILE 指定的文件中写入了目标绝对 epoch 毫秒（前缀 "="）或偏移毫秒（整数）时，
// 仅平移本服务进程的 Date / Date.now() 墙钟，不通过 NODE_OPTIONS 传给子进程。
const fs = require('fs');
const file = process.env.R300_CLOCK_FILE;
const RealDate = Date;
const realNow = RealDate.now.bind(RealDate);

let mode = 'offset';
let val = 0;

function syncClock() {
  if (!file) return;
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) {
      mode = 'offset';
      val = 0;
    } else if (raw.startsWith('=')) {
      const target = Number(raw.slice(1));
      if (Number.isFinite(target)) {
        mode = 'fixed';
        val = target;
      }
    } else {
      const off = Number(raw);
      if (Number.isFinite(off)) {
        mode = 'offset';
        val = off;
      }
    }
  } catch {
    mode = 'offset';
    val = 0;
  }
}

function currentNow() {
  syncClock();
  return mode === 'fixed' ? val : realNow() + val;
}

syncClock();

globalThis.Date = new Proxy(RealDate, {
  construct(target, args, newTarget) {
    return Reflect.construct(target, args.length ? args : [currentNow()], newTarget);
  },
  apply() {
    return new RealDate(currentNow()).toString();
  },
  get(target, prop, receiver) {
    if (prop === 'now') return currentNow;
    return Reflect.get(target, prop, receiver);
  },
});
