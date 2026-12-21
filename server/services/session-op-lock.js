// r228(方案 1.2a、接口 3.2 公共约定):按会话互斥。
// 同一份会话记录上的发送(只锁把消息交给命令行这一步,不锁整个回合)、文件预演与真还原、单文件恢复、对话回退的预览与提交、trim
// 排成一队,先到先做。队按会话记录的真实路径分。排队超过 30 秒 → 503 SESSION_OP_BUSY,fn 不执行,也不再占队。
// 出队后、动手前按操作种类复查(排队期间情况可能已变):回合是否在跑;命令行进程登记里有没有本后端以外的存活进程在用这个会话
// (有就 409 SESSION_IN_USE:不再起续接进程,免得两个进程同写一份会话记录)。复查不通过时 fn 不执行。
import fs from 'node:fs';
import path from 'node:path';
import { isSessionIdShape } from './session-reader.js';

export const SESSION_OP_WAIT_MS = 30 * 1000;
export const SESSION_OP_BUSY = Object.freeze({ ok: false, status: 503, code: 'SESSION_OP_BUSY', error: '这个会话有别的操作在进行，请稍后再试' });
export const SESSION_IN_USE = Object.freeze({ ok: false, status: 409, code: 'SESSION_IN_USE', error: '这个会话正被另一个命令行进程使用，请先结束它' });

// 操作种类 → 出队后复查什么。running:回合在跑时回 409 SESSION_RUNNING 用的句子(null = 回合在跑也照做);
// inUse:命令行进程登记里有本后端以外的存活进程在用这个会话时,是否回 409 SESSION_IN_USE。
const sessionOpKinds = {
  send: Object.freeze({ running: null, inUse: false }), // 发送:只排队;回合在跑时照常交给命令行(排队、引导另有处理)
  'rewind-preview': Object.freeze({ running: null, inUse: true }), // 3.2.1 预演:回合在跑也可以(只读)
  'rewind-files': Object.freeze({ running: '会话正在回复，请先停止再还原文件', inUse: true }), // 3.2.1 真还原
  'restore-file': Object.freeze({ running: '会话正在回复，请先停止再恢复文件', inUse: true }), // 3.2.3 单文件恢复
  // 对话回退的预览、提交与 trim:只排队,回合在跑等判定沿用 session-history.js 自己的(接口未变)
  'history-preview': Object.freeze({ running: null, inUse: false }),
  'history-submit': Object.freeze({ running: null, inUse: false }),
  trim: Object.freeze({ running: null, inUse: false }),
};
// r268 (R228-3): 删会话排入会话锁，不查回合在跑也不查外部进程登记；保持非枚举自有属性以兼容既有 Object.keys 断言。
Object.defineProperty(sessionOpKinds, 'delete', {
  value: Object.freeze({ running: null, inUse: false }),
  enumerable: false,
  writable: false,
  configurable: false,
});
export const SESSION_OP_KINDS = Object.freeze(sessionOpKinds);

// 队的键:会话记录的真实路径;文件还不在时取所在目录的真实路径 + 文件名,再不行用绝对路径。macOS、Windows 的文件系统默认不分
// 大小写,同一份记录可能以不同大小写的路径到达(项目目录名、会话编号),这两个平台上键转小写(只会多排队,不会漏排)。
// 同步取键:取键与入队之间不让出事件循环,到达的先后就是执行的先后。
function queueKeyOf(sessionFile, platform) {
  const abs = path.resolve(sessionFile);
  let key;
  try {
    key = fs.realpathSync.native(abs);
  } catch {
    try { key = path.join(fs.realpathSync.native(path.dirname(abs)), path.basename(abs)); } catch { key = abs; }
  }
  return platform === 'darwin' || platform === 'win32' ? key.toLowerCase() : key;
}

/**
 * 建一把按会话互斥的锁。getChecks() → { isRunning(sessionId) → boolean, registration(sessionId) → Promise<'live'|'unverified'|'none'>, hasQueuedWork?(sessionId) → boolean }
 * (登记已排除本后端起的进程)。种类要复查而对应的函数没给 → 抛错(配置错误,不静默放行)。
 * → { withSessionOp(sessionFile, kind, fn), waitingCount(sessionFile) }
 * withSessionOp → fn 的返回值(fn 抛错照抛,锁照样放),或 { ok:false, status, code, error }(排队超时 503、复查不通过 409)。
 * sessionFile 须是 <会话编号>.jsonl;kind 须是 SESSION_OP_KINDS 里的一种;不合格抛 TypeError,不排队。
 */
export function createSessionOpLock({ getChecks = () => ({}), waitMs = SESSION_OP_WAIT_MS, platform = process.platform } = {}) {
  const queues = new Map(); // 键 → { waiters:[grant…] };键在表里 = 有操作正在做
  const acquire = (key) => {
    const queue = queues.get(key);
    if (!queue) { queues.set(key, { waiters: [] }); return true; }
    return new Promise((resolve) => {
      const grant = () => { clearTimeout(timer); resolve(true); };
      const timer = setTimeout(() => {
        const at = queue.waiters.indexOf(grant);
        if (at >= 0) queue.waiters.splice(at, 1);
        resolve(false);
      }, waitMs);
      queue.waiters.push(grant);
    });
  };
  // 直接交给排队的下一个(键留在表里),同一时刻新来的插不了队
  const release = (key) => {
    const next = queues.get(key)?.waiters.shift();
    if (next) next(); else queues.delete(key);
  };

  async function recheck(policy, sessionId, checks) {
    if (policy.running && (checks.isRunning(sessionId) || (typeof checks.hasQueuedWork === 'function' && checks.hasQueuedWork(sessionId)))) {
      return { ok: false, status: 409, code: 'SESSION_RUNNING', error: policy.running };
    }
    if (policy.inUse) {
      let reg;
      try { reg = await checks.registration(sessionId); } catch { reg = 'unverified'; } // 读不了登记:按在用处理,不起续接进程
      if (reg !== 'none') return { ...SESSION_IN_USE };
    }
    return null;
  }

  async function withSessionOp(sessionFile, kind, fn) {
    const policy = Object.hasOwn(SESSION_OP_KINDS, kind) ? SESSION_OP_KINDS[kind] : null;
    if (!policy) throw new TypeError(`withSessionOp:没有这种操作 ${String(kind)}`);
    if (typeof sessionFile !== 'string' || !isSessionIdShape(path.basename(sessionFile, '.jsonl')) || !sessionFile.endsWith('.jsonl')) {
      throw new TypeError('withSessionOp:sessionFile 必须是 <会话编号>.jsonl');
    }
    if (typeof fn !== 'function') throw new TypeError('withSessionOp:fn 必须是函数');
    const checks = getChecks() || {};
    if ((policy.running && typeof checks.isRunning !== 'function') || (policy.inUse && typeof checks.registration !== 'function')) {
      throw new Error('withSessionOp:出队后复查的依赖没有配置(setSessionOpChecks)');
    }
    const key = queueKeyOf(sessionFile, platform);
    if (!(await acquire(key))) return { ...SESSION_OP_BUSY };
    try {
      const refused = await recheck(policy, path.basename(sessionFile, '.jsonl'), checks);
      if (refused) return refused;
      return await fn();
    } finally {
      release(key);
    }
  }

  /** 这份会话记录上排队等着的操作个数(不含正在做的那个;单测与诊断用)。 */
  const waitingCount = (sessionFile) => queues.get(queueKeyOf(sessionFile, platform))?.waiters.length ?? 0;

  return { withSessionOp, waitingCount };
}

// ── 生产环境的那一把锁 ─────────────────────────────────────────────────────────────────────────────
// 复查依赖由 chat.js 在模块载入时给(进程表与命令行登记都在那里),本模块不反向引用路由层。
let configuredChecks = {};
export function setSessionOpChecks({ isRunning, registration, hasQueuedWork = null } = {}) {
  if (typeof isRunning !== 'function' || typeof registration !== 'function') {
    throw new TypeError('setSessionOpChecks:isRunning 与 registration 都必须是函数');
  }
  if (hasQueuedWork !== null && typeof hasQueuedWork !== 'function') {
    throw new TypeError('setSessionOpChecks:hasQueuedWork 必须是函数或 null');
  }
  configuredChecks = { isRunning, registration, hasQueuedWork };
}
const defaultLock = createSessionOpLock({ getChecks: () => configuredChecks });

/** 见 createSessionOpLock。 */
export function withSessionOp(sessionFile, kind, fn) {
  return defaultLock.withSessionOp(sessionFile, kind, fn);
}
