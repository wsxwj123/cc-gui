// r26-J2:限量读取 fetch Response 的文本 body(从 routes/provider-quota.js:64 抽出共用)。
//
// 为什么必须限量:本后端的下游 host 全是【用户自填】的(生图/额度查询的中转站),
// 坏掉或恶意的上游回一坨超大 body,单进程后端无界读 = 全局 OOM。
//
// 两道闸:①content-length 预检 —— 声明超限直接取消流,一个字节都不读;
// ②流式限量读 —— 上游谎报 content-length(或 chunked 无声明)时,读到超限即停,
// 退出 for-await 会取消流,不会继续收。
//
// 返回: string = 完整 body;null = 超限(调用方按"体积过大"处理,别当内容用)。
// 默认上限 1MB 保持 provider-quota 既有行为;调用方按场景传自己的限值。
import { promises as fsp, constants as fsConstants, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import path from 'node:path';

export async function readCapped(res, maxBytes = 1_000_000) {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) {
    try { await Promise.resolve(res.body?.cancel?.()).catch(() => {}); } catch {}
    return null;
  }
  if (!res.body) return '';
  let size = 0;
  const parts = [];
  if (typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    let overflow = false;
    let failed = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        size += buf.length;
        if (size > maxBytes) { overflow = true; return null; }
        parts.push(buf);
      }
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      if (overflow || failed) {
        try { await Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
      }
      try { reader.releaseLock(); } catch {}
    }
    return Buffer.concat(parts).toString('utf8');
  }
  let overflow = false;
  let failed = false;
  try {
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) { overflow = true; return null; }
      parts.push(buf);
    }
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    if (overflow || failed) {
      try { await Promise.resolve(res.body?.cancel?.()).catch(() => {}); } catch {}
    }
  }
  return Buffer.concat(parts).toString('utf8');
}

// r230(安全审计「重要 1」):限量读本机的普通文件,给工作区 .mcp.json 与命令行配置 .claude.json 用。
// 工作区可能是克隆来的仓库:.mcp.json 做成指向 /dev/zero 的符号链接,整份读会一直读到 Node 的长度上限(每次多占数百 MB);
// 做成命名管道,阻塞方式打开会一直等写端(异步读占住线程池线程,同步读卡死事件循环)。所以:
//  ①非阻塞打开(Windows 没有 O_NONBLOCK,按 0);②在同一个句柄上取文件信息,不是普通文件 → 抛 code 'ENOTREG',
//    超过上限 → 抛 'EFBIG';③用同一个句柄最多读到上限加 1 字节(取信息之后文件变长也按超限算);句柄一律关闭。
// 打开失败原样抛出(不存在仍是 ENOENT)。返回 UTF-8 文本,与 readFile(file, 'utf-8') 相同(BOM 不剥)。
export const MCP_JSON_MAX_BYTES = 1024 * 1024; // 工作区 .mcp.json 的读取上限(取数层与跨会话服务共用)
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0);
const NEXT_CHUNK = 64 * 1024;
const fileError = (code) => Object.assign(new Error(code === 'EFBIG' ? '文件超过读取上限' : '不是普通文件'), { code });

function checkCapArgs(maxBytes, st) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new TypeError('maxBytes 必须是非负整数');
  if (!st) return;
  // isDirectory:调用方据此分开「是目录」与命名管道、设备、套接字等(r249b:.mcp.json 名单前者按没有这份文件、后者按读不全)
  if (!st.isFile()) throw Object.assign(fileError('ENOTREG'), { isDirectory: st.isDirectory() });
  if (st.size > maxBytes) throw fileError('EFBIG');
}

/**
 * 纯词法路径归一(零磁盘 I/O,避免探测卡住的挂载点):
 * - 非字符串、空串、含 NUL、Win32 `\\?\` 扩展前缀返回 null(跳过合并、直接透传底层);
 * - Win32 其余扩展/设备前缀(正反混合斜杠形如 `^[\\/]{2}[?.][\\/]`)跳过 path.win32.resolve 词法折叠,返回 `\0raw:<原串>` 精确字面键去重合并;
 * - 非根路径保留尾斜杠及末段 `.`/`..`(含 Windows `C:.` / `C:..`)目录语义,防止 POSIX `ENOTDIR` 与普通文件碰撞;
 * - Windows 统一反斜杠并转小写,POSIX 保持大小写敏感;
 * - 已知前提:纯词法 `path.resolve` 会折叠经过不存在目录段、普通文件段或符号链接的 `..` 路径,这是零磁盘 I/O 权衡下的预期语义。
 */
export function normalizeReadKey(file, platform = process.platform) {
  if (typeof file !== 'string' || file === '' || file.includes('\0') || file.startsWith('\\\\?\\')) return null;
  const isWin = platform === 'win32';
  if (isWin && /^[\\/]{2}[?.][\\/]/.test(file)) return `\0raw:${file}`;
  const pathMod = isWin ? path.win32 : path.posix;
  const resolved = pathMod.resolve(file);
  const isRoot = resolved === pathMod.parse(resolved).root;
  const dirSemantic = isWin
    ? /(?:[\\/]|(?:^|[\\/]|^[A-Za-z]:)\.\.?)$/.test(file)
    : /(?:\/|(?:^|\/)\.\.?)$/.test(file);
  let key = dirSemantic && !isRoot ? `${resolved}${pathMod.sep}` : resolved;
  if (isWin) key = key.replace(/\//g, '\\').toLowerCase();
  return key;
}

const inflightReads = new Map(); // 词法归一路径(或兜底键 `${key}\0cap:${wantLimit}`) → { promise, limit, maxWanted, shared }

async function doReadRegularFileCappedBuffer(file, maxBytes) {
  const fh = await fsp.open(file, OPEN_FLAGS);
  try {
    const st = await fh.stat();
    checkCapArgs(maxBytes, st);
    const chunks = [];
    let total = 0;
    // 先按取到的大小加 1 读,读不到文件尾再按块接着读,读满上限加 1 字节即停
    for (let want = st.size + 1; total <= maxBytes; want = NEXT_CHUNK) {
      const buf = Buffer.allocUnsafe(Math.min(want, maxBytes + 1 - total));
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      chunks.push(buf.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > maxBytes) throw fileError('EFBIG');
    return Buffer.concat(chunks, total);
  } finally { await fh.close(); }
}

/** 同步占位入表后发起一次底层限量读,供主路径与兜底复合键路径共用。 */
function startInflightRead(mapKey, file, limit) {
  let resolveRaw;
  let rejectRaw;
  const raw = new Promise((res, rej) => { resolveRaw = res; rejectRaw = rej; });
  const entry = { promise: raw, limit, maxWanted: limit, shared: false };
  const cleanup = () => { if (inflightReads.get(mapKey) === entry) inflightReads.delete(mapKey); };
  raw.then(cleanup, cleanup);
  inflightReads.set(mapKey, entry);
  doReadRegularFileCappedBuffer(file, limit).then(resolveRaw, rejectRaw);
  return entry;
}

/** 兜底路径按 `${key}\0cap:${wantLimit}` 合并同上限读取,与主路径隔离、必终止且防集体穿透。 */
async function readWithFallbackKey(fallbackKey, file, wantLimit, { asBuffer }) {
  let entry = inflightReads.get(fallbackKey);
  if (entry) entry.shared = true;
  else entry = startInflightRead(fallbackKey, file, wantLimit);
  const buf = await entry.promise;
  return asBuffer ? (entry.shared ? Buffer.from(buf) : buf) : buf.toString('utf-8');
}

/**
 * 统一在途合并内核(r256 / R230-8):
 * - 先校验 maxBytes,非法参数立即抛 TypeError 不入表;
 * - 同路径在途异步读取按纯词法键(含 `..` 词法折叠前提)合并为 1 次底层打开,settle 前置清理不缓存;
 * - 大上限复用小上限抛 EFBIG 时按 maxWanted 一步升限(同步入表),受 retries < 2 与小上限插队检测约束必终止,
 *   兜底路径改走复合键 `${key}\0cap:${wantLimit}` 合并同上限读取,防并发集体穿透。
 */
async function coalescedRead(file, maxBytes, { asBuffer }) {
  checkCapArgs(maxBytes);
  const key = normalizeReadKey(file, process.platform);
  if (key === null) {
    const buf = await doReadRegularFileCappedBuffer(file, maxBytes);
    return asBuffer ? buf : buf.toString('utf-8');
  }
  const wantLimit = maxBytes;
  const fallbackKey = `${key}\0cap:${wantLimit}`;
  let failedLimit = -1;
  let retries = 0;
  let targetLimit = wantLimit;
  for (;;) {
    if (retries >= 2) return await readWithFallbackKey(fallbackKey, file, wantLimit, { asBuffer });
    let entry = inflightReads.get(key);
    if (entry) {
      if (retries > 0 && entry.limit <= failedLimit) {
        return await readWithFallbackKey(fallbackKey, file, wantLimit, { asBuffer });
      }
      entry.shared = true;
      if (wantLimit > entry.maxWanted) entry.maxWanted = wantLimit;
    } else {
      entry = startInflightRead(key, file, targetLimit);
    }
    try {
      const buf = await entry.promise;
      if (wantLimit < entry.limit && buf.length > wantLimit) throw fileError('EFBIG');
      return asBuffer ? (entry.shared ? Buffer.from(buf) : buf) : buf.toString('utf-8');
    } catch (err) {
      if (err?.code === 'EFBIG' && wantLimit > entry.limit) {
        failedLimit = Math.max(failedLimit, entry.limit);
        targetLimit = Math.max(wantLimit, entry.maxWanted);
        retries += 1;
        continue;
      }
      throw err;
    }
  }
}

/** 限量读本机普通文件(UTF-8 文本);同路径在途并发按纯词法键(含 `..` 词法折叠前提)合并为 1 次底层打开。 */
export function readRegularFileCapped(file, maxBytes) {
  return coalescedRead(file, maxBytes, { asBuffer: false });
}

/** 同 readRegularFileCapped,返回原始字节(r249b:.mcp.json 名单按严格 UTF-8 解码,认出不是有效 UTF-8 的文件)。 */
export function readRegularFileCappedBuffer(file, maxBytes) {
  return coalescedRead(file, maxBytes, { asBuffer: true });
}

/** readRegularFileCapped 的同步版(调用方在同步代码里,如会话冷启动时的检查)。 */
export function readRegularFileCappedSync(file, maxBytes) {
  checkCapArgs(maxBytes);
  const fd = openSync(file, OPEN_FLAGS);
  try {
    const st = fstatSync(fd);
    checkCapArgs(maxBytes, st);
    const chunks = [];
    let total = 0;
    for (let want = st.size + 1; total <= maxBytes; want = NEXT_CHUNK) {
      const buf = Buffer.allocUnsafe(Math.min(want, maxBytes + 1 - total));
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (!bytesRead) break;
      chunks.push(buf.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > maxBytes) throw fileError('EFBIG');
    return Buffer.concat(chunks, total).toString('utf-8');
  } finally { closeSync(fd); }
}
