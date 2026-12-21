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
  if (Number.isFinite(len) && len > maxBytes) { await res.body?.cancel?.().catch(() => {}); return null; }
  if (!res.body) return '';
  let size = 0;
  const parts = [];
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > maxBytes) return null; // 退出 for-await 会取消流,不会继续收
    parts.push(chunk);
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
 * - 非字符串、空串、含 NUL、Windows 扩展长度路径 `\\?\` 返回 null(跳过合并、直接透传底层);
 * - 非根路径保留尾斜杠及末段 `.`/`..`(含 Windows `C:.` / `C:..`)目录语义,防止 POSIX `ENOTDIR` 与普通文件碰撞;
 * - Windows 统一反斜杠并转小写,POSIX 保持大小写敏感。
 */
export function normalizeReadKey(file, platform = process.platform) {
  if (typeof file !== 'string' || file === '' || file.includes('\0') || file.startsWith('\\\\?\\')) return null;
  const isWin = platform === 'win32';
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

const inflightReads = new Map(); // 词法归一路径 → { promise, limit, maxWanted, shared }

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

/**
 * 统一在途合并内核(r256 / R230-8):
 * - 先校验 maxBytes,非法参数立即抛 TypeError 不入表;
 * - 同路径在途异步读取合并为 1 次底层打开,settle 前置清理不缓存;
 * - 大上限复用小上限抛 EFBIG 时按 maxWanted 一步升限(同步入表),并受 retries < 2 与小上限插队检测约束必终止。
 */
async function coalescedRead(file, maxBytes, { asBuffer }) {
  checkCapArgs(maxBytes);
  const key = normalizeReadKey(file, process.platform);
  if (key === null) {
    const buf = await doReadRegularFileCappedBuffer(file, maxBytes);
    return asBuffer ? buf : buf.toString('utf-8');
  }
  const wantLimit = maxBytes;
  let failedLimit = -1;
  let retries = 0;
  let targetLimit = wantLimit;
  for (;;) {
    if (retries >= 2) {
      const buf = await doReadRegularFileCappedBuffer(file, wantLimit);
      return asBuffer ? buf : buf.toString('utf-8');
    }
    let entry = inflightReads.get(key);
    if (entry) {
      if (retries > 0 && entry.limit <= failedLimit) {
        const buf = await doReadRegularFileCappedBuffer(file, wantLimit);
        return asBuffer ? buf : buf.toString('utf-8');
      }
      entry.shared = true;
      if (wantLimit > entry.maxWanted) entry.maxWanted = wantLimit;
    } else {
      const limit = targetLimit;
      let resolveRaw;
      let rejectRaw;
      const raw = new Promise((res, rej) => { resolveRaw = res; rejectRaw = rej; });
      entry = { promise: raw, limit, maxWanted: limit, shared: false };
      const cleanup = () => { if (inflightReads.get(key) === entry) inflightReads.delete(key); };
      raw.then(cleanup, cleanup);
      inflightReads.set(key, entry);
      doReadRegularFileCappedBuffer(file, limit).then(resolveRaw, rejectRaw);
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
