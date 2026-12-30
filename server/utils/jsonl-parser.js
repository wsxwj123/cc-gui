import { createReadStream, constants } from 'fs';
import { open } from 'fs/promises';

const LF = 0x0A;
const CR = 0x0D;

/**
 * r242:按行读文本流,**只按 \n 切** —— 与命令行、开发包读会话记录同口径。readline 还把 \r、U+2028、U+2029
 * 当换行,而 JSON.stringify 不转义 U+2028 / U+2029:工具输出里带它们的记录会被切成几段、每段都解析失败、
 * 整条丢掉(界面比命令行少一条,当前分支判定、回退点、分叉都跟着错)。读会话记录一律走这里或 newLineBreaker。
 *
 * - 行尾的 \r 去掉(\r\n 结尾的文件与 \n 结尾的读出同样的行);单独的 \r 不算换行(JSON.stringify 会转义 \r,
 *   命令行写不出这种文件);末段没有 \n 也交出一行(非空才交)。
 * - onLine(line) 同步调用;返回 false = 提前收工:同一块里剩下的行也不再交出,并销毁流(关 fd)。
 *   onLine 抛错 = 销毁流并以该错误拒绝。
 * - 兑现 { stopped }:stopped=true 表示提前收工,或流没读到结尾就被调用方销毁(如中止);流出错 → 拒绝。
 *   收工后这里的 error 监听仍挂着:销毁后流若补发 error,不会变成无人处理的 error 事件掀翻进程。
 * - 一行跨块时只把各块里属于它的那段记下来,换行到了才拼一次。流没设编码时按 utf8 解码(跨块的多字节字符由解码器拼好)。
 */
export function forEachLineNL(readable, onLine) {
  return new Promise((resolve, reject) => {
    if (!readable.readableEncoding) readable.setEncoding('utf8');
    let pieces = [];
    let settled = false;
    const finish = (err, stopped) => {
      if (settled) return;
      settled = true;
      pieces = [];
      readable.off('data', onData);
      readable.off('end', onEnd);
      readable.off('close', onClose);
      if (err) reject(err);
      else resolve({ stopped });
    };
    // 交出一行;返回 false = 不再往下交
    const deliver = (line) => {
      let r;
      try {
        r = onLine(line.charCodeAt(line.length - 1) === CR ? line.slice(0, -1) : line);
      } catch (err) {
        finish(err);
        readable.destroy();
        return false;
      }
      if (r !== false) return true;
      finish(null, true);
      readable.destroy();
      return false;
    };
    function onData(chunk) {
      if (settled) return;
      let from = 0;
      for (;;) {
        const at = chunk.indexOf('\n', from);
        if (at === -1) {
          if (from < chunk.length) pieces.push(from ? chunk.slice(from) : chunk);
          return;
        }
        let line = chunk.slice(from, at);
        if (pieces.length) { pieces.push(line); line = pieces.join(''); pieces = []; }
        from = at + 1;
        if (!deliver(line)) return;
      }
    }
    function onEnd() {
      if (settled) return;
      const last = pieces.join('');
      pieces = [];
      if (last && !deliver(last)) return;
      finish(null, false);
    }
    // 没等到 end 就关了 = 调用方销毁了流(中止)
    function onClose() { finish(null, true); }
    readable.on('data', onData);
    readable.on('end', onEnd);
    readable.on('close', onClose);
    readable.on('error', (err) => finish(err));
  });
}

/**
 * Parse a JSONL file into an array of parsed JSON objects.
 * 只按 \n 切行(forEachLineNL,r242);空白行跳过,坏行丢弃。
 * @param {string} filePath
 * @param {object} [options]
 * @param {number} [options.limit] - Max lines to read(精确:读够即停读、关文件)
 * @param {number} [options.skip] - Skip first N lines
 * @param {AbortSignal} [options.signal] - r168:中止即停读、关文件,以 AbortError 拒绝(不给半截
 *   结果,免得调用方当成完整文件);不传 = 旧行为逐字不变
 * @param {boolean} [options.regularOnly] - r249d:只读普通文件(见 openRegularStream);不传 = 旧行为逐字不变
 * @returns {Promise<object[]>}
 */
export async function parseJsonl(filePath, { limit, skip, signal, regularOnly = false } = {}) {
  // r168:请求方在开读前就已断开 → 不开文件。
  if (signal?.aborted) throw readAbortedError();
  const results = [];
  let lineNum = 0;
  const input = regularOnly ? await openRegularStream(filePath) : createReadStream(filePath, { encoding: 'utf-8' });
  if (!input) return results; // regularOnly 下的空文件
  // 提前收工(limit / 中止)都要销毁流 = 关 fd:listProjects 每次请求要跑几百到几千次(每个 jsonl 一次),
  // 早收工不关 fd 必然 EMFILE(实测 readline 的 close 不关流,300 次早关 = 300 个常开 fd)。销毁后流若补发
  // 'error',无人处理会直接掀翻进程,因此挂一个空 handler 吞掉;真正的读取错误由 forEachLineNL 转成 reject。
  input.on('error', () => {});
  // regularOnly 是异步打开:打开期间被中止 → 销毁流(关句柄)后拒绝。默认读法同步建流,走不到这里。
  if (signal?.aborted) { input.destroy(); throw readAbortedError(); }
  // r168:中止 = 销毁流;forEachLineNL 随之收工,下面按 aborted 拒绝。
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    input.destroy();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await forEachLineNL(input, (line) => {
      if (aborted) return false;
      if (line.trim()) {
        lineNum++;
        if (!skip || lineNum > skip) {
          try {
            results.push(JSON.parse(line));
          } catch {
            // skip malformed lines
          }
        }
      }
      // limit 必须精确:读够就停,同一块里已缓冲的行也不再交出(只靠关流的话 limit:10 实测返回一整块的量)
      return !(limit && results.length >= limit);
    });
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try { input.destroy(); } catch {}
  }
  if (aborted) throw readAbortedError();
  return results;
}

function readAbortedError() {
  return Object.assign(new Error('jsonl read aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
}

// r249d:parseJsonl 的 regularOnly。会话目录里可能有命名管道、指向设备文件的链接:阻塞方式打开命名管道会一直等写端(占住线程池
// 线程,调用方的 await 永不返回;后端启动时的信任快照曾因此不监听端口),设备文件可能读不完。所以非阻塞打开,在同一个句柄上取文件
// 信息:不是普通文件 → 关句柄、抛 code 'EISDIR'(目录)或 'ENOTREG'(命名管道、设备文件、套接字等),一个字节都不读;是普通文件
// → 只读到打开时的长度(边写边长的文件也有尽头)。空文件返回 null(没有可读的行)。返回的流关闭时一并关句柄。
export async function openRegularStream(filePath) {
  // r364: POSIX 下追加 O_NOFOLLOW 在 open 阶段原子拒收符号链接，彻底消除 lstat->open TOCTOU。
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0);
  const fh = await open(filePath, flags);
  let st;
  try {
    st = await fh.stat();
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
  if (!st.isFile() || st.size === 0) {
    await fh.close().catch(() => {});
    if (st.isFile()) return null;
    throw Object.assign(new Error('parseJsonl: not a regular file'), { code: st.isDirectory() ? 'EISDIR' : 'ENOTREG' });
  }
  return fh.createReadStream({ encoding: 'utf-8', start: 0, end: st.size - 1 });
}

/**
 * Stream-parse a JSONL file, calling callback for each record.
 * Useful for large files where you don't want to hold everything in memory.
 * 只按 \n 切行(forEachLineNL,r242)。
 */
export async function streamJsonl(filePath, callback) {
  let count = 0;
  await forEachLineNL(createReadStream(filePath, { encoding: 'utf-8' }), (line) => {
    if (!line.trim()) return;
    try {
      callback(JSON.parse(line), count);
      count++;
    } catch {
      // skip malformed lines
    }
  });
  return count;
}

/**
 * Read just the first and last N lines of a JSONL file for preview.
 *
 * 仍需逐行读完整个文件(totalLines 被会话列表当 messageCount 用,且调用方要顺路
 * 收集中部记录如 compact_boundary),但**只对头尾各 edgeSize 行做 JSON.parse**:
 * tail 存原始字符串环形缓冲,关闭时才解析。回调是 onLine(raw string) 而非解析后
 * 的对象,调用方先做廉价子串过滤再自己 parse —— 大会话里这一步把 parse 次数从
 * 数万降到几十。只按 \n 切行(forEachLineNL,r242),行尾 \r 已去掉。
 *
 * 语义细节(与旧实现的差异,调用方已核对):
 * - head 只收成功解析的记录,坏行不占名额(同旧实现)。
 * - tail 环形缓冲按"非空行"计,坏行会占名额 → 尾部若全是坏行,tail 可能少于
 *   edgeSize 条解析结果。调用方只取 tail 末条/逆序找首个 assistant,可接受。
 * - totalLines 仍是"非空行数"(含坏行),与旧实现一致。
 */
export async function readJsonlEdges(filePath, edgeSize = 3, onLine) {
  const head = [];
  let totalLines = 0;
  const tailRaw = [];
  const input = createReadStream(filePath, { encoding: 'utf-8' });
  input.on('error', () => {}); // 见 parseJsonl:销毁后的补发 error 不能掀翻进程
  try {
    await forEachLineNL(input, (line) => {
      if (!line.trim()) return;
      totalLines++;
      if (head.length < edgeSize) {
        try { head.push(JSON.parse(line)); } catch {}
      }
      tailRaw.push(line);
      if (tailRaw.length > edgeSize) tailRaw.shift();
      if (onLine) onLine(line);
    });
  } finally {
    try { input.destroy(); } catch {}
  }
  const tail = [];
  for (const raw of tailRaw) {
    try { tail.push(JSON.parse(raw)); } catch {}
  }
  return { head, tail, totalLines };
}

/**
 * 字节级断行扫描器:**只认 \n(0x0A)**,与 forEachLineNL、命令行、开发包同口径(r242:U+2028、U+2029、
 * 单独的 \r 都不算换行)。按 0x0A 切是 UTF-8 安全的:0x0A 不会出现在多字节序列内部,行首必是字符边界。
 *
 * `next(from)`(from = 当前行的行首)返回 { at, next, end } | null:\n 在 at,下一行从 next = at+1 起;
 * end = 行内容的终点(at 前紧挨着 \r 且该 \r 不早于 from 时为 at-1,即去掉 \r\n 的 \r)。行被块边界切开、
 * \r 在上一块时 end = at,由调用方自己去掉。每次从 from 往后找,同一 buffer 上 from 单调不减时总计线性。
 */
export function newLineBreaker(buf) {
  return {
    next(from) {
      const at = buf.indexOf(LF, from);
      if (at === -1) return null;
      return { at, next: at + 1, end: at > from && buf[at - 1] === CR ? at - 1 : at };
    },
  };
}

/**
 * 读 [offset, offset+len) 的原始字节(越界自动夹取:offset<0 从 0 起,越过 EOF 的部分
 * 直接短读)。给锚点校验(/增量读的前缀哈希)用。**调用方负责文件存在**,不存在会抛出
 * fs 的 ENOENT —— 与 readJsonlEdges 同语义(错误不外吞)。
 */
export async function readBytesAt(filePath, offset, len) {
  const n = Math.floor(Number(len) || 0);
  if (n <= 0) return Buffer.alloc(0);
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(n);
    const { bytesRead } = await fh.read(buf, 0, n, start);
    return bytesRead === n ? buf : buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * 从 EOF 向前按块回读,直到凑够 minLines 条**非空**行(或到文件头)。
 *
 * 语义与 readJsonlEdges 的 tailRaw 逐字对齐:非空行(**坏行也占名额**、空白行不占)、
 * 只按 \n 切(newLineBreaker,r242)、行尾 \r 去掉、文件末没有 \n 的尾段
 * 也算一行(取到即非空)。返回 { lines, startOffset },lines 为**文件顺序**的最后
 * minLines 条非空行,startOffset = lines[0] 的字节偏移(一条都没取到时 = size)。
 *
 * 注意:这里读的是**原始行字符串**,不 JSON.parse(与 readJsonlEdges 一样,尾部坏行
 * 解析后会被丢弃 —— 由调用方各自 parse 决定)。
 */
export async function readTailWindow(filePath, size, { minLines = 40, blockBytes = 256 * 1024 } = {}) {
  const total = Math.max(0, Math.floor(Number(size) || 0));
  if (!total) return { lines: [], startOffset: 0 };
  const block = Math.max(1024, Math.floor(blockBytes) || 256 * 1024);
  let lines = [];                 // { off, text },文件顺序
  let pending = Buffer.alloc(0);  // 左端未定界的片段(其起点还在更前面)
  let pos = total;
  while (true) {
    const from = Math.max(0, pos - block);
    const chunk = await readBytesAt(filePath, from, pos - from);
    pos = from;
    const region = pending.length ? Buffer.concat([chunk, pending]) : chunk;
    const breaker = newLineBreaker(region);
    const base = from;
    let p = 0;
    let cut = 0; // >0:本区域左端那段残片的终点(不含),它整段留作下一轮的 pending
    const found = [];
    for (;;) {
      const br = breaker.next(p);
      if (!br) break;
      if (p === 0 && base > 0) {
        // 块边界落在行中间(256KB 不可能是行长整数倍,这是常态):region[0..br.at] 的左半
        // 还在更靠前的一块里,收下它就会把一行拆成两条"半行"(两条都 JSON.parse 失败)。
        // 整段(含其断行符)留给下一轮 —— 下一轮 region = [chunk][pending] 正好把它接在
        // 新块右侧拼回整行(与 session-profile.js 的 eachLine 同口径,只是方向相反)。
        // base===0 时这段是文件首行,照常收(见下面的 else)。
        cut = br.next;
      } else {
        const text = region.subarray(p, br.end).toString('utf-8');
        if (text.trim()) found.push({ off: base + p, text });
      }
      p = br.next;
    }
    // p>0:本区域右端是行边界,剩下的尾段是一条完整行(右端要么是文件尾,要么是
    // 已收集行的起点,而后者前面紧挨着一个 \n)。p===0:整块都落在某一行内部。
    if (p > 0 && p < region.length) {
      const text = region.subarray(p).toString('utf-8').replace(/\r$/, '');
      if (text.trim()) found.push({ off: base + p, text });
      p = region.length;
    } else if (p === 0 && pos === 0) {
      // 到文件头了:pending 就是文件的首行,右端同样在行边界上。
      const text = region.toString('utf-8').replace(/\r$/, '');
      if (text.trim()) found.push({ off: 0, text });
      p = region.length;
    }
    if (found.length) lines = found.concat(lines);
    // cut>0:残片(含断行符)就是新的 pending;否则按老口径取本次未定界的尾段 ——
    // 「整块落在行内」(p===0 且找不到断行符)时 pending = 整块,不能改坏。
    pending = cut
      ? Buffer.from(region.subarray(0, cut))
      : (p >= region.length ? Buffer.alloc(0) : Buffer.from(region.subarray(p)));
    if (lines.length >= minLines || pos === 0) break;
  }
  const tail = lines.slice(-minLines);
  return { lines: tail.map((l) => l.text), startOffset: tail.length ? tail[0].off : total };
}

// ── r207:快速扫描(按字节范围逐行读,行首就看得出类型的元数据行不解析)────────────────
export const SCAN_CHUNK_BYTES = 4 * 1024 * 1024;   // 每读一块(≤4MB)回报一次进展;块与块之间的 await 即让出
const SCAN_HEAD_LIMIT = 8192;                       // 行首找顶层 type 最多看这么多字节,超了按「看不出」照常解析
// 读块用的缓冲复用(每次扫描借一块、用完还回,最多留 2 块):一次打开 150 个转写时不再每个文件新开几 MB,
// 省掉随之而来的缺页与垃圾回收(实测首次读 150 个转写的 CPU 大半花在这上面)。同时进行的扫描各借各的。
const scanBufferPool = [];
function borrowScanBuffer() {
  return scanBufferPool.pop() || Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
}
function returnScanBuffer(buf) {
  if (scanBufferPool.length < 2) scanBufferPool.push(buf);
}

function scanRangeError(message) {
  return new RangeError(`scanJsonlRange: ${message}`);
}
function isOffset(v) {
  return Number.isSafeInteger(v) && v >= 0;
}

/**
 * 只按 JSON.stringify 的写法(无空白)读行首的顶层 `type`:`{"k":标量,…,"type":"X"`。
 * 键带转义、type 之前有对象 / 数组值、有空白、type 不是不带转义的字符串、看到头还没碰到 type → null
 * (调用方照常解析)。重复键(JSON.parse 取最后一个)这里认第一个 —— JSON.stringify 写不出重复键。
 */
export function leadingRecordType(buf, limit = SCAN_HEAD_LIMIT) {
  const n = Math.min(buf.length, limit);
  if (n < 2 || buf[0] !== 0x7B) return null;                   // {
  let i = 1;
  for (;;) {
    if (buf[i] !== 0x22) return null;                         // 键以 " 开头
    const keyStart = i + 1;
    let j = keyStart;
    while (j < n && buf[j] !== 0x22 && buf[j] !== 0x5C) j++;
    if (j >= n || buf[j] !== 0x22) return null;               // 键里有转义 / 看到头
    const isType = j - keyStart === 4 && buf[keyStart] === 0x74 && buf[keyStart + 1] === 0x79
      && buf[keyStart + 2] === 0x70 && buf[keyStart + 3] === 0x65;
    i = j + 1;
    if (buf[i] !== 0x3A) return null;                         // :
    i += 1;
    if (isType) {
      if (buf[i] !== 0x22) return null;
      const vs = i + 1;
      let k = vs;
      while (k < n && buf[k] !== 0x22 && buf[k] !== 0x5C) k++;
      if (k >= n || buf[k] !== 0x22) return null;
      return buf.toString('utf-8', vs, k);
    }
    const c = buf[i];
    if (c === 0x22) {                                         // 字符串值:跳过转义
      i += 1;
      while (i < n && buf[i] !== 0x22) i += buf[i] === 0x5C ? 2 : 1;
      if (i >= n) return null;
      i += 1;
    } else if (c === 0x7B || c === 0x5B || c === undefined) {
      return null;                                            // 对象 / 数组值:不往里看
    } else {
      while (i < n && buf[i] !== 0x2C && buf[i] !== 0x7D) i++; // true / false / null / 数字
      if (i >= n) return null;
    }
    if (buf[i] !== 0x2C) return null;                         // 遇到 } = 没有顶层 type
    i += 1;
  }
}

/**
 * r207:按字节范围逐行扫描 JSONL,解析出的每条记录交给 onRecord(record, 行首偏移)。
 * 只按 \n 切行(r242,与 forEachLineNL / newLineBreaker、命令行、开发包同口径:U+2028、U+2029、单独的 \r
 * 都不算换行),行尾 \r 去掉(跨块的 \r\n 也一样);只有空白的行跳过;坏行丢弃。
 * 长行跨块时只把各块里属于它的那段记下来,换行到了才拼一次,不重扫、不每块整段拷贝。
 *
 * - start / end:非负安全整数且 start ≤ end,否则 RangeError。end 缺省或超过打开时的大小 = 打开时大小
 *   (之后追加的不读)。start 不在行首(前一个字节不是 \n)→ 从下一个行首开始(第一行残片丢掉);end 应落在行首。
 * - requireNewline:true(缺省)= 没写完换行的末段不算;false = 同 forEachLineNL,末段非空也算一行。
 * - skipTypes(type, rawLine):行首能确定顶层 type(leadingRecordType)且它返回 true → 不解析直接跳过;
 *   看不出就照常解析。rawLine 是读块缓冲上的视图,只在回调里有效(缓冲会被下一块复用)。
 * - 打开时文件不存在 / 不是普通文件 → 抛错(ENOENT / EISDIR / EINVAL);不对命名管道等阻塞。
 * - 读的时候文件变短 → 停在实际文件尾,返回 shortRead:true(调用方按「文件变了」处理)。
 * - 每读一块(≤4MB)回调 onProgress(累计读到的字节数);signal 中止 → 关文件,以 AbortError 拒绝。
 * @returns {Promise<{ endOffset: number, shortRead: boolean }>} endOffset = 已按行处理到哪(最后一个 \n 之后;
 *   requireNewline:false 且末段已算一行时为读到的末尾)
 */
export async function scanJsonlRange(filePath, {
  start = 0, end, skipTypes, requireNewline = true, signal, onRecord, onProgress,
} = {}) {
  if (!isOffset(start)) throw scanRangeError('start must be a non-negative safe integer');
  if (end !== undefined && (!isOffset(end) || end < start)) throw scanRangeError('end must be a safe integer ≥ start');
  if (signal?.aborted) throw readAbortedError();
  const fh = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK || 0));
  let chunk = null;
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw Object.assign(new Error('scanJsonlRange: not a regular file'), { code: st.isDirectory() ? 'EISDIR' : 'EINVAL' });
    }
    const stop = end === undefined ? st.size : Math.min(end, st.size);
    let pos = start;          // 下一次从文件哪里读
    let bytesRead = 0;
    let shortRead = false;
    let endOffset = Math.min(start, stop);
    let pieces = [];          // 当前这一行在之前各块里的部分(各自拷出来的,读块缓冲会被复用)
    let lineAt = start;       // 当前这一行的行首偏移
    let discardFirst = false; // start 落在行中间:第一行是残片,不算

    if (start > 0 && start < stop) {
      // start 前一个字节是 \n → 行首;否则(含 \r\n 的 \r 与 \n 之间、U+2028 之后)第一行是残片
      const prev = Buffer.alloc(1);
      const { bytesRead: got } = await fh.read(prev, 0, 1, start - 1);
      if (got < 1 || prev[0] !== LF) discardFirst = true;
    }

    const emit = (lineBuf, offset) => {
      if (discardFirst) { discardFirst = false; return; }
      // 行尾 \r(\r\n 文件;行跨块时 \r 可能来自上一块)去掉
      const line = lineBuf.length && lineBuf[lineBuf.length - 1] === CR ? lineBuf.subarray(0, lineBuf.length - 1) : lineBuf;
      if (!line.length) return;
      if (skipTypes) {
        const type = leadingRecordType(line);
        if (type !== null && skipTypes(type, line)) return;
      }
      const text = line.toString('utf-8');
      if (!text.trim()) return;
      let record;
      try { record = JSON.parse(text); } catch { return; }
      onRecord?.(record, offset);
    };
    const takeLine = (buf, from, to) => {
      if (!pieces.length) return buf.subarray(from, to);
      pieces.push(buf.subarray(from, to));
      const whole = Buffer.concat(pieces);
      pieces = [];
      return whole;
    };

    chunk = borrowScanBuffer();
    for (;;) {
      const want = Math.min(SCAN_CHUNK_BYTES, stop - pos);
      let n = 0;
      if (want > 0) {
        const r = await fh.read(chunk, 0, want, pos);
        n = r.bytesRead;
        pos += n;
        bytesRead += n;
        if (n < want) shortRead = true;
        if (signal?.aborted) throw readAbortedError();
      }
      const final = shortRead || pos >= stop;
      const region = chunk.subarray(0, n);
      const base = pos - n;   // region[0] 的文件偏移
      const breaker = newLineBreaker(region);
      let p = 0;
      for (;;) {
        const br = breaker.next(p);
        if (!br) break;
        emit(takeLine(region, p, br.at), lineAt);
        if (signal?.aborted) throw readAbortedError();
        p = br.next;
        lineAt = base + p;
        endOffset = lineAt;
      }
      if (!final) {
        if (n > p) pieces.push(Buffer.from(region.subarray(p, n)));   // 每段只拷一次;换行到了才拼整行
        onProgress?.(bytesRead);
        continue;
      }
      // 末段(没有 \n 结尾):requireNewline:false 时同 forEachLineNL 算一行
      if (!requireNewline && (p < n || pieces.length)) {
        emit(takeLine(region, p, n), lineAt);
        endOffset = base + n;
      }
      pieces = [];
      onProgress?.(bytesRead);
      if (signal?.aborted) throw readAbortedError();
      return { endOffset, shortRead };
    }
  } finally {
    if (chunk) returnScanBuffer(chunk);
    await fh.close().catch(() => {});
  }
}
