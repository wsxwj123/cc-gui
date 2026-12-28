import { Router } from 'express';
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { homedir } from 'os';

// r29 取证:Windows 公开版"用一段时间整个窗口消失"拿不到证据,因为三条链路
// 全部零记录。本文件承载其中的前端上报链 + 三个日志文件的公共原语(白名单只
// 放行这一个新文件):
//   ① POST /api/client-log —— 前端 window error/unhandledrejection 上报落 client.log
//   ② writeCrashLog —— server/index.js 全局崩溃 handler 落 crash.log
//   ③ rotateLogIfBig —— 启动时日志滚动(server.log 在 Rust 侧 spawn 前同口径滚动,
//      因为 stderr 句柄由它持有,JS 侧改名打开中的文件在 Windows 上会失败)
// r322 防护:为 crash.log 增加运行期 20 MiB 单文件硬上限、按目标路径分桶的滑窗限流,
// 以及跨平台断管识别(isBrokenPipeError)与全局崩溃重入/限流/断流守卫(createCrashGuard)。

const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5MB,超了启动时滚动成 .old(只留一代)
const MAX_FIELD_CHARS = 2048; // message/stack 单字段截断 2KB
const RATE_LIMIT_MS = 5000; // 同消息 5s 限流(崩溃刷屏防打爆磁盘)

export const MAX_CRASH_LOG_BYTES = 20 * 1024 * 1024; // 20 MiB 运行期单文件硬上限
export const CRASH_RATE_WINDOW_MS = 1000; // crash.log 滑窗长度(ms)
export const CRASH_RATE_MAX_PER_WINDOW = 20; // 每窗口最多正常落盘条数
const MAX_CRASH_BUCKETS = 64; // 限流分桶上限,防长期运行内存泄漏

const BROKEN_PIPE_CODES = new Set(['EPIPE', 'ERR_STREAM_DESTROYED', 'EOF']);
const crashRateBuckets = new Map(); // normalizedPath -> { windowStart, count, warned }

export function guiLogDir() {
  return join(homedir(), '.claude-gui');
}

// 跨平台路径归一化作分桶 key:Windows 下统一路径分隔符并忽略大小写。
function crashBucketKey(filePath) {
  const abs = resolve(String(filePath));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function pruneCrashBuckets(now, targetMax) {
  for (const [k, b] of crashRateBuckets) {
    if (now - b.windowStart >= CRASH_RATE_WINDOW_MS) {
      crashRateBuckets.delete(k);
    }
  }
  while (crashRateBuckets.size > targetMax) {
    const oldestKey = crashRateBuckets.keys().next().value;
    if (oldestKey === undefined) break;
    crashRateBuckets.delete(oldestKey);
  }
}

function formatCrashStack(err) {
  try {
    const raw = (err && typeof err === 'object' && err.stack) ? err.stack : err;
    return String(raw).slice(0, MAX_FIELD_CHARS);
  } catch {
    try {
      return JSON.stringify(err).slice(0, MAX_FIELD_CHARS);
    } catch {
      return '[unserializable error]';
    }
  }
}

// 识别 stdio/管道断流错误(EPIPE / ERR_STREAM_DESTROYED / EOF,含 err.cause.code)。
export function isBrokenPipeError(err) {
  if (!err || typeof err !== 'object') return false;
  try {
    if (typeof err.code === 'string' && BROKEN_PIPE_CODES.has(err.code)) return true;
    const cause = err.cause;
    if (cause && typeof cause === 'object' && typeof cause.code === 'string' && BROKEN_PIPE_CODES.has(cause.code)) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

// 日志滚动:超过 5MB 改名 <file>.old,下次写入自然开新文件。返回是否发生了滚动。
// 任何失败都静默(滚动失败不该影响启动),测试可直接传 /tmp 样本路径。
export function rotateLogIfBig(filePath, maxBytes = MAX_LOG_BYTES) {
  try {
    if (!existsSync(filePath)) return false;
    if (statSync(filePath).size <= maxBytes) return false;
    renameSync(filePath, filePath + '.old');
    return true;
  } catch { return false; }
}

// 单行 JSON 追加。同步写:崩溃路径上进程随时可能死,不能等异步 flush。
export function appendJsonLine(filePath, obj) {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    appendFileSync(filePath, JSON.stringify(obj) + '\n');
    return true;
  } catch { return false; }
}

// 受单文件字节上限约束的同步 JSON 行追加:精确校验 UTF-8 字节数,绝不突破 maxBytes。
function appendCrashLineBounded(filePath, obj, maxBytes = MAX_CRASH_LOG_BYTES) {
  try {
    let currentSize = 0;
    try {
      currentSize = statSync(filePath).size;
    } catch (e) {
      if (e?.code !== 'ENOENT') return false;
    }
    const line = JSON.stringify(obj) + '\n';
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (currentSize >= maxBytes || currentSize + lineBytes > maxBytes) {
      return false;
    }
    mkdirSync(dirname(filePath), { recursive: true });
    appendFileSync(filePath, line);
    return true;
  } catch {
    return false;
  }
}

// server 全局崩溃落盘:uncaughtException / unhandledRejection 各一行 JSON
// (时间戳/类型/stack 截 2KB)。dir 参数仅测试用,默认 ~/.claude-gui。
// 受按路径分桶的滑窗限流(1000ms 内最多 20 条,首次超限落 1 条 crashLogRateLimited 摘要)
// 与单文件 20 MiB 运行期硬上限双重约束。
export function writeCrashLog(type, err, dir = guiLogDir()) {
  const filePath = join(dir, 'crash.log');
  const key = crashBucketKey(filePath);
  const now = Date.now();

  let bucket = crashRateBuckets.get(key);
  if (!bucket) {
    if (crashRateBuckets.size >= MAX_CRASH_BUCKETS) {
      pruneCrashBuckets(now, MAX_CRASH_BUCKETS - 1);
    }
    bucket = { windowStart: now, count: 0, warned: false };
    crashRateBuckets.set(key, bucket);
  } else if (now - bucket.windowStart >= CRASH_RATE_WINDOW_MS) {
    bucket.windowStart = now;
    bucket.count = 0;
    bucket.warned = false;
  }

  if (bucket.count >= CRASH_RATE_MAX_PER_WINDOW) {
    if (!bucket.warned) {
      bucket.warned = true;
      appendCrashLineBounded(filePath, {
        ts: now,
        iso: new Date(now).toISOString(),
        type: 'crashLogRateLimited',
        stack: `crash.log rate limited: exceeded ${CRASH_RATE_MAX_PER_WINDOW} entries within ${CRASH_RATE_WINDOW_MS}ms; suppressing further entries in current window (trigger=${String(type)})`,
      });
    }
    return false;
  }

  bucket.count += 1;
  return appendCrashLineBounded(filePath, {
    ts: now,
    iso: new Date(now).toISOString(),
    type: String(type),
    stack: formatCrashStack(err),
  });
}

// 全局崩溃守卫:合并 uncaughtException / unhandledRejection 的同步重入锁、入口滑窗限流、
// safeStderr 断管保护与一次性幂等 stderr 断流止血逻辑。
export function createCrashGuard({
  writeCrash = writeCrashLog,
  safeStderr = (...args) => { console.error(...args); },
  onBrokenStderr = () => {},
  maxPerWindow = CRASH_RATE_MAX_PER_WINDOW,
  windowMs = CRASH_RATE_WINDOW_MS,
  now = () => Date.now(),
} = {}) {
  const activeKinds = new Set();
  let stderrBroken = false;
  let brokenStderrHandled = false;
  let windowStart = 0;
  let windowCount = 0;

  function triggerBrokenStderr(err, { skipCrashLog = false } = {}) {
    stderrBroken = true;
    if (brokenStderrHandled) return false;
    brokenStderrHandled = true;
    if (!skipCrashLog) {
      try { writeCrash('stderrBroken', err); } catch {}
    }
    try { onBrokenStderr(err); } catch {}
    return true;
  }

  function writeStderr(...args) {
    if (stderrBroken) return false;
    try {
      safeStderr(...args);
      return true;
    } catch (e) {
      if (isBrokenPipeError(e)) {
        triggerBrokenStderr(e);
      }
      return false;
    }
  }

  function consumeWindow() {
    const t = now();
    if (windowStart === 0 || t - windowStart >= windowMs) {
      windowStart = t;
      windowCount = 0;
    }
    if (windowCount >= maxPerWindow) return false;
    windowCount += 1;
    return true;
  }

  function handle(kind, err, writeFn) {
    if (activeKinds.has(kind)) return { handled: false, reason: 'reentrant' };
    activeKinds.add(kind);
    try {
      const brokenPipe = isBrokenPipeError(err);
      if (stderrBroken || (kind === 'uncaughtException' && brokenPipe)) {
        if (!brokenStderrHandled) {
          try {
            if (writeFn) writeFn();
            else writeCrash(kind, err);
          } catch {}
        }
        triggerBrokenStderr(err, { skipCrashLog: true });
        return { handled: true, brokenPipe: true };
      }

      if (!consumeWindow()) {
        return { handled: false, reason: 'rate_limited' };
      }

      try {
        if (writeFn) writeFn();
        else writeCrash(kind, err);
      } catch {}

      if (!stderrBroken && !brokenPipe) {
        writeStderr(`[${kind}]`, err);
      }
      return { handled: true, brokenPipe: false };
    } finally {
      activeKinds.delete(kind);
    }
  }

  return {
    handle,
    writeStderr,
    handleBrokenStderr: (err) => triggerBrokenStderr(err),
    isStderrBroken: () => stderrBroken,
  };
}

// logDir 参数化是为了测试(/tmp 样本,绝不碰真实 ~/.claude-gui);
// 生产默认绑 guiLogDir()。
export function createClientLogRouter(logDir = guiLogDir()) {
  const router = Router();
  const lastSeen = new Map(); // message -> ts(同消息 5s 限流)

  // POST /api/client-log { kind, message, stack, url }
  // 挂载在 /api(authMiddleware 之后)自动带鉴权。限流命中也回 ok ——
  // 上报方是 fire-and-forget,不需要区分。
  router.post('/client-log', (req, res) => {
    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const message = String(body.message || '').slice(0, MAX_FIELD_CHARS);
    if (!message) return res.status(400).json({ error: 'message 必填' });

    const now = Date.now();
    const last = lastSeen.get(message);
    if (last !== undefined && now - last < RATE_LIMIT_MS) {
      return res.json({ ok: true, throttled: true });
    }
    lastSeen.set(message, now);
    // 防 Map 无限涨:超 500 条先清过期项,清不动就整体清空(限流状态丢了
    // 只是多写几行,不至于泄漏内存)。
    if (lastSeen.size > 500) {
      for (const [k, t] of lastSeen) { if (now - t >= RATE_LIMIT_MS) lastSeen.delete(k); }
      if (lastSeen.size > 500) lastSeen.clear();
    }

    appendJsonLine(join(logDir, 'client.log'), {
      ts: now,
      iso: new Date(now).toISOString(),
      kind: String(body.kind || 'error').slice(0, 32),
      message,
      stack: String(body.stack || '').slice(0, MAX_FIELD_CHARS),
      url: String(body.url || '').slice(0, 512),
    });
    res.json({ ok: true });
  });

  return router;
}

const router = createClientLogRouter();
export default router;
