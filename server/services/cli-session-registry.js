// r223(接口 3.0「命令行登记」、3.11):有没有命令行进程在为某个会话干活。
// 命令行启动时写 <配置目录>/sessions/<pid>.json,一直保留到手上这一轮和排着的消息跑完(RESEARCH 第 20 节);后端被杀后
// 孤儿命令行还会接着写会话记录,核对排队消息时据此认出它,不把它处理着的消息当成没发出去。
// 同目录还有 <pid>.<哈希>.key(对等通信令牌):这里只列目录,只打开文件名合 /^\d+\.json$/ 的普通文件(不跟软链接)、且文件名里的进程号活着的,
// 只取 pid / sessionId / startedAt 三个字段;登记内容不写日志、不进返回值。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { powershellExePath } from '../utils/win-cmd.js';

const REGISTRATION_NAME = /^\d+\.json$/;
const START_SLACK_MS = 2000; // 进程启动时刻晚于 startedAt 超过这么多 → 编号已被别的进程复用
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

const isPid = (pid) => Number.isSafeInteger(pid) && pid > 0;

/** 进程是否还在。EPERM = 进程在、属于别的用户(编号被复用的情形,交给启动时刻排除)。Windows 上 Node 同样支持信号 0。 */
export function processAlive(pid) {
  if (!isPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

// ps 的 lstart(LC_ALL=C 下形如「Thu Dec  3 10:20:30 2026」,本机时区、精确到秒)→ 毫秒;认不出返回 null。
function parseLstart(text) {
  const m = String(text || '').trim().match(/^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})$/);
  if (!m || !(m[1] in MONTHS)) return null;
  const t = new Date(Number(m[6]), MONTHS[m[1]], Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])).getTime();
  return Number.isFinite(t) ? t : null;
}

// 跑一个命令,输出交给 parse;起不来(含同步抛出的 spawn EPERM)、出错、超时 → null。不会拒绝。
function outputOf(file, args, options, parse) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { encoding: 'utf8', windowsHide: true, ...options }, (err, stdout) => resolve(err ? null : parse(stdout)));
    } catch {
      resolve(null);
    }
  });
}
const epochMs = (text) => {
  const t = String(text || '').trim();
  const n = Number(t);
  return /^\d+$/.test(t) && Number.isSafeInteger(n) && n > 0 ? n : null;
};

// macOS:用系统自带的 perl 调 sysctl({ CTL_KERN=1, KERN_PROC=14, KERN_PROC_PID=1, pid })(系统调用号 SYS___sysctl=202),
// 读 kinfo_proc 开头的 p_starttime(timeval:8 字节秒 + 4 字节微秒;ps 显示的启动时刻也取自这个字段)。进程不在时返回长度 0。
// 不先用 ps:ps 是 setuid 程序,被 sandbox-exec 套住的进程执行不了它(验收环境的后端就这样跑),perl 不是 setuid。
const DARWIN_STARTTIME_PL = 'my $mib = pack("i4", 1, 14, 1, $ARGV[0]); my $buf = "\\0" x 1024; my $len = pack("Q", 1024); '
  + 'exit 2 if syscall(202, $mib, 4, $buf, $len, 0, 0) < 0; exit 3 if unpack("Q", $len) < 16; '
  + 'my ($sec, $usec) = unpack("q l", $buf); print $sec * 1000 + int($usec / 1000), "\\n";';

/**
 * 进程启动时刻(毫秒),取不到(进程不在、命令不可用、超时、输出认不出)返回 null,不会拒绝。
 * macOS:perl 调 sysctl(见上),失败再退回 ps。Linux:ps 的 lstart(LC_ALL=C;精确到秒、向下取整,只会比实际早,
 * 真进程不会被误判为「晚于 startedAt」)。Windows:CIM 的 Win32_Process.CreationDate(wmic 在新系统上已移除),换算成
 * UTC 毫秒;命令串里只用单引号(execFile 在 Windows 上对参数里的双引号转义很脆),进程号是校验过的整数。
 */
export async function processStartTime(pid) {
  if (!isPid(pid)) return null;
  if (process.platform === 'win32') {
    const command = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; `
      + `if ($p -and $p.CreationDate) { [long](($p.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds) }`;
    return outputOf(
      powershellExePath(process.env),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
      { timeout: 8000 },
      epochMs,
    );
  }
  if (process.platform === 'darwin') {
    const viaSysctl = await outputOf('/usr/bin/perl', ['-e', DARWIN_STARTTIME_PL, String(pid)], { timeout: 3000 }, epochMs);
    if (viaSysctl !== null) return viaSysctl;
  }
  return outputOf('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 3000, env: { ...process.env, LC_ALL: 'C' } }, parseLstart);
}

// 第二批第 21 条:单个登记文件超过这么大不解析(按「未验证」处理);同时在判的登记文件个数上限 —— 登记目录里有几千份陈旧登记时
// 不至于一次打开几千个文件(EMFILE 会让核对接口回 500)。
const MAX_REGISTRATION_BYTES = 64 * 1024;
const READ_CONCURRENCY = 16;
const OVERSIZED = Symbol('oversized-registration');

// 读一份登记,只留三个字段。列目录之后被删(命令行刚退出)、不是普通文件、写到一半或不是 JSON 对象 → null(跳过);超过上限 →
// OVERSIZED(不解析);其他读错误照抛。最多读上限加 1 个字节:stat 之后文件又被写大,同样认得出超限,不会整份读进内存。
async function readRegistration(file) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
  } catch (e) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
  let text;
  try {
    const st = await handle.stat();
    if (!st.isFile()) return null;
    if (st.size > MAX_REGISTRATION_BYTES) return OVERSIZED;
    const buf = Buffer.alloc(MAX_REGISTRATION_BYTES + 1);
    let length = 0;
    while (length < buf.length) {
      const { bytesRead } = await handle.read(buf, length, buf.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_REGISTRATION_BYTES) return OVERSIZED;
    text = buf.toString('utf8', 0, length);
  } finally {
    await handle.close().catch(() => {});
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  return { pid: parsed.pid, sessionId: parsed.sessionId, startedAt: parsed.startedAt };
}

// 一份会话相符的登记:'live' 有效 / 'unverified' 未验证 / 'ignore' 忽略(接口 3.0)。knownAlive = 读之前已按文件名确认这个进程号活着。
async function judgeRegistration(reg, knownAlive, isAlive, startTimeOf) {
  if (!isPid(reg.pid)) return 'ignore';
  let alive = knownAlive;
  if (!alive) {
    try { alive = await isAlive(reg.pid); } catch { return 'unverified'; } // 判断不了是否还在:按不安静处理
  }
  if (!alive) return 'ignore';
  if (typeof reg.startedAt !== 'number' || !Number.isFinite(reg.startedAt)) return 'unverified';
  let started;
  try { started = await startTimeOf(reg.pid); } catch { started = null; }
  if (typeof started !== 'number' || !Number.isFinite(started)) return 'unverified';
  return started <= reg.startedAt + START_SLACK_MS ? 'live' : 'ignore';
}

// 一个登记文件(第二批第 21 条):先按文件名里的进程号确认进程还在 —— 不在就不打开(陈旧登记一律跳过);判断不了照常读。
// 超过上限 → 'unverified'(不解析,会话不论);会话不符、内容里的 pid 是本后端自己起的 → 'ignore';其余按接口 3.0 判。
async function judgeFile({ pid, file }, sessionId, own, isAlive, startTimeOf) {
  let alive;
  try { alive = !!(await isAlive(pid)); } catch { alive = null; }
  if (alive === false) return 'ignore';
  const reg = await readRegistration(file);
  if (reg === OVERSIZED) return 'unverified';
  if (!reg || reg.sessionId !== sessionId || own.has(reg.pid)) return 'ignore';
  return judgeRegistration(reg, alive === true && reg.pid === pid, isAlive, startTimeOf);
}

/**
 * 有没有命令行进程在为 sessionId 干活(接口 3.0、3.11)→ Promise 'live' | 'unverified' | 'none'。
 * 有一份有效登记 → 'live';没有有效的、有未验证的 → 'unverified';否则 'none'(登记目录不存在也是 'none')。
 * deps.configDir:命令行配置目录(与读历史同一个根,必填);isAlive(pid)、startTimeOf(pid) 可注入,默认按本机平台取。
 * deps.ownPids:本后端自己起的命令行进程号(数组或 Set,可省);文件名或内容里的 pid 是其中之一的登记不算(第二批第 18 条)。
 * 第二批第 21 条:先按文件名里的进程号确认进程存活再读;单个文件超过 64KB 不解析、按未验证;同时在判的文件最多 16 个。
 * 列目录或读某份登记出错(不存在除外)→ 拒绝,调用方按「读取登记出错」处理。只读,不改、不删任何登记。
 */
export async function liveRegistration(sessionId, { configDir, isAlive = processAlive, startTimeOf = processStartTime, ownPids = [] } = {}) {
  if (typeof configDir !== 'string' || !configDir) throw new TypeError('liveRegistration 需要 configDir');
  if (typeof sessionId !== 'string' || !sessionId) return 'none';
  const dir = path.join(configDir, 'sessions');
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return 'none';
    throw e;
  }
  const own = new Set([...(ownPids || [])].filter(isPid));
  const candidates = [];
  for (const d of entries) {
    if (!d.isFile() || !REGISTRATION_NAME.test(d.name)) continue;
    const pid = Number(d.name.slice(0, -'.json'.length));
    if (!isPid(pid) || own.has(pid)) continue; // 进程号超出安全整数、本后端自己起的命令行:不打开
    candidates.push({ pid, file: path.join(dir, d.name) });
  }
  // 固定个数的工作者依次取文件判;已有一份有效、或某份读出错(照抛,整体拒绝)后不再取新的。
  let live = false;
  let unverified = false;
  let failed = false;
  let next = 0;
  const worker = async () => {
    while (!live && !failed && next < candidates.length) {
      let verdict;
      try {
        verdict = await judgeFile(candidates[next++], sessionId, own, isAlive, startTimeOf);
      } catch (e) {
        failed = true;
        throw e;
      }
      if (verdict === 'live') live = true;
      else if (verdict === 'unverified') unverified = true;
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, candidates.length) }, worker));
  return live ? 'live' : unverified ? 'unverified' : 'none';
}

// 单测用:ps 输出的解析(沙箱里的单测执行不了 setuid 的 ps,只能直接测解析)。
export const __parseLstart = parseLstart;
