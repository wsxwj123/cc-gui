// r338: 无 CDP 状态的跨平台受管浏览器锁发现、4 重进程归属核验、安全清锁、强杀前二次复核与三平台监听端口归属校验。
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ManagedBrowserError,
  managedProfilesRoot,
  parseSafeJson,
} from '../utils/managed-browser-guard.js';
import { powershellExePath, taskkillExePath } from '../utils/win-cmd.js';

const execFileP = promisify(execFile);
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

export const GRACEFUL_CLOSE_TIMEOUT_MS = 3_000;
export const FORCE_KILL_WAIT_MS = 1_000;
export const WS_PATH_RE = /^\/devtools\/browser\/[A-Za-z0-9-]+$/;

export const DEFAULT_ALLOWED_BROWSER_BASENAMES = Object.freeze([
  'google chrome',
  'microsoft edge',
  'google chrome for testing',
  'chromium',
  'chromium-browser',
  'chrome',
  'google-chrome',
  'google-chrome-stable',
  'microsoft-edge',
  'microsoft-edge-stable',
  'chrome.exe',
  'msedge.exe',
]);

export function buildAllowedBrowserBasenames(detected = null) {
  const set = new Set(DEFAULT_ALLOWED_BROWSER_BASENAMES);
  if (detected?.kernel?._binaryPath) {
    const b = path.basename(String(detected.kernel._binaryPath)).toLowerCase();
    if (b) set.add(b);
  }
  if (Array.isArray(detected?.browsers)) {
    for (const item of detected.browsers) {
      if (item?.verified && item?._binaryPath) {
        const b = path.basename(String(item._binaryPath)).toLowerCase();
        if (b) set.add(b);
      }
    }
  }
  if (detected?.managed?.binaryPath) {
    const b = path.basename(String(detected.managed.binaryPath)).toLowerCase();
    if (b) set.add(b);
  }
  return set;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** 校验专属档案目录及其已存在父链（含 ~/.claude-gui 父目录至 managedProfilesRoot）无符号链接跳转。 */
export function assertSafeProfileDirectory(profileDir, { homeOverride = null } = {}) {
  const root = path.resolve(managedProfilesRoot(homeOverride));
  const parentRoot = path.dirname(root);
  const target = path.resolve(profileDir);

  // 先检查 ~/.claude-gui 父目录（若已存在）不得为软链且须为目录
  if (parentRoot && parentRoot !== root) {
    try {
      const parentSt = fs.lstatSync(parentRoot);
      if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
        throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', '受管浏览器配置父目录异常（符号链接或非目录）');
      }
    } catch (err) {
      if (err instanceof ManagedBrowserError) throw err;
      if (err?.code !== 'ENOENT') {
        throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', '无法安全检查受管浏览器配置父目录');
      }
    }
  }

  // 检查 root 本身（若已存在）不得为软链且须为目录
  try {
    const rootSt = fs.lstatSync(root);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
      throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', '受管浏览器档案根目录异常（符号链接或非目录）');
    }
  } catch (err) {
    if (err instanceof ManagedBrowserError) throw err;
    if (err?.code !== 'ENOENT') {
      throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', '无法安全检查受管浏览器档案根目录');
    }
  }

  // 逐级检查从 root 到 target 的所有已存在段
  const rel = path.relative(root, target);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    const segs = rel.split(path.sep).filter(Boolean);
    let cur = root;
    for (const seg of segs) {
      cur = path.join(cur, seg);
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', '专属浏览器档案目录为符号链接或非目录，拒绝操作');
        }
      } catch (err) {
        if (err instanceof ManagedBrowserError) throw err;
        if (err?.code === 'ENOENT') {
          return { exists: false };
        }
        throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', '无法安全检查专属浏览器档案目录');
      }
    }
    return { exists: true };
  }

  // 测试传入自定义 profileDir 时同样检查目标自身
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', '专属浏览器档案目录为符号链接或非目录，拒绝操作');
    }
    return { exists: true };
  } catch (err) {
    if (err instanceof ManagedBrowserError) throw err;
    if (err?.code === 'ENOENT') return { exists: false };
    throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', '无法安全检查专属浏览器档案目录');
  }
}

/** 使用 lastIndexOf('-') 拆解 POSIX SingletonLock 软链目标，兼容含连字符主机名。 */
export function parsePosixSingletonLockTarget(linkTarget) {
  if (typeof linkTarget !== 'string' || !linkTarget) return null;
  const idx = linkTarget.lastIndexOf('-');
  if (idx <= 0) return null;
  const lockHost = linkTarget.slice(0, idx);
  const pidStr = linkTarget.slice(idx + 1);
  if (!lockHost || !/^\d+$/.test(pidStr)) return null;
  const pid = Number(pidStr);
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  return { lockHost, pid };
}

/** 构造用于比对的规范路径候选集（含 realpath 与 macOS /var↔/private/var、/tmp↔/private/tmp 双向别名）。 */
export function buildProfilePathCandidates(profileDir, platform = process.platform) {
  const isWin = platform === 'win32';
  const pMod = isWin ? path.win32 : path.posix;
  const rawSet = new Set();
  const add = (p) => {
    if (typeof p !== 'string' || !p) return;
    let s = p.trim();
    if (isWin && /^\\\\\?\\[A-Za-z]:/i.test(s)) s = s.slice(4);
    s = pMod.resolve(s).replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    if (s.length > 1) s = s.replace(/\/+$/, '');
    const norm = platform === 'linux' ? s : s.toLowerCase();
    rawSet.add(norm);
    if (platform === 'darwin') {
      if (norm === '/private/var' || norm.startsWith('/private/var/')) {
        rawSet.add(norm.slice('/private'.length));
      } else if (norm === '/var' || norm.startsWith('/var/')) {
        rawSet.add(`/private${norm}`);
      }
      if (norm === '/private/tmp' || norm.startsWith('/private/tmp/')) {
        rawSet.add(norm.slice('/private'.length));
      } else if (norm === '/tmp' || norm.startsWith('/tmp/')) {
        rawSet.add(`/private${norm}`);
      }
    }
  };
  add(profileDir);
  try {
    add(fs.realpathSync(profileDir));
  } catch { /* 目录可能尚未创建 */ }
  return [...rawSet];
}

function normalizeArgPath(rawVal, platform = process.platform) {
  if (typeof rawVal !== 'string') return '';
  let s = rawVal.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1);
  }
  if (!s) return '';
  const isWin = platform === 'win32';
  if (isWin && /^\\\\\?\\[A-Za-z]:/i.test(s)) s = s.slice(4);
  const pMod = isWin ? path.win32 : path.posix;
  let norm = pMod.resolve(s).replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (norm.length > 1) norm = norm.replace(/\/+$/, '');
  return platform === 'linux' ? norm : norm.toLowerCase();
}

/** Windows / 类 Shell 双引号词法解析，支持含空格路径与 --user-data-dir="C:\a b\p"。 */
export function parseQuotedCommandLine(cmdLine) {
  if (typeof cmdLine !== 'string' || !cmdLine.trim()) return [];
  const args = [];
  let cur = '';
  let inQuotes = false;
  let hasToken = false;
  for (let i = 0; i < cmdLine.length; i += 1) {
    const ch = cmdLine[i];
    if (ch === '"') {
      hasToken = true;
      if (inQuotes && cmdLine[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (hasToken) {
        args.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) args.push(cur);
  return args;
}

/** 精确全等校验 argv 数组是否不含 --type= 且携带 --user-data-dir=<profileDir>。 */
export function matchesProfileDirInArgv(argv, profileDir, { platform = process.platform } = {}) {
  if (!Array.isArray(argv) || argv.length === 0) return false;
  const candidates = new Set(buildProfilePathCandidates(profileDir, platform));
  let matchedDir = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    const lower = arg.toLowerCase();
    if (lower.startsWith('--type=') || lower === '--type') {
      return false;
    }
    if (lower.startsWith('--user-data-dir=')) {
      const val = arg.slice('--user-data-dir='.length);
      if (candidates.has(normalizeArgPath(val, platform))) {
        matchedDir = true;
      }
    } else if (lower === '--user-data-dir' && i + 1 < argv.length) {
      const val = String(argv[i + 1] || '');
      if (candidates.has(normalizeArgPath(val, platform))) {
        matchedDir = true;
      }
    }
  }
  return matchedDir;
}

/**
 * 在无引号空格拼接的 POSIX `ps -ww -o args=` 字符串中精确全等边界匹配 `--user-data-dir=<profileDir>`，
 * 支持含空格路径，彻底免疫 `<profileDir>-other` 兄弟目录与子目录误判，同时排除 `--type=`。
 */
export function matchesProfileDirInPosixArgs(argsStr, profileDir, { platform = process.platform } = {}) {
  if (typeof argsStr !== 'string' || !argsStr.trim()) return false;
  if (/(?:^|\s)--type(?:=|\s|$)/i.test(argsStr)) return false;

  const haystack = platform === 'linux' ? argsStr : argsStr.toLowerCase();
  const candidates = buildProfilePathCandidates(profileDir, platform);

  const isValidRightBoundary = (str, pos) => {
    if (pos >= str.length) return true;
    const ch = str[pos];
    // 允许闭合引号后接空白/末尾
    if (ch === '"' || ch === "'") {
      const afterQ = pos + 1;
      return afterQ >= str.length || /\s/.test(str[afterQ]);
    }
    // 紧跟非空白字符（如 -other 或 /subdir）一律拒绝
    if (!/\s/.test(ch)) return false;
    // 跳过空白，检查后续 token 是否为下一选项（-xxx）或常见尾部目标 URL（about:/http:/https:/data:/file:/chrome:）
    const rest = str.slice(pos).trimStart();
    if (!rest) return true;
    if (rest.startsWith('-')) return true;
    if (/^(?:about:|https?:\/\/|data:|file:\/\/|chrome:\/\/)/i.test(rest)) return true;
    return false;
  };

  for (const cand of candidates) {
    for (const prefix of ['--user-data-dir=', '--user-data-dir ']) {
      const needle = `${prefix}${cand}`;
      let from = 0;
      while (from < haystack.length) {
        const idx = haystack.indexOf(needle, from);
        if (idx < 0) break;
        from = idx + 1;
        // 左边界须为行首、空白或引号
        if (idx > 0 && !/[\s"']/.test(haystack[idx - 1])) continue;
        // 允许候选路径末尾带额外单个斜杠
        let endIdx = idx + needle.length;
        while (endIdx < haystack.length && haystack[endIdx] === '/') endIdx += 1;
        if (isValidRightBoundary(haystack, endIdx)) return true;
      }
    }
  }
  return false;
}

/** 解析 Linux /proc/<pid>/stat 中位于最后一个 ')' 之后的第 20 项（即全局第 22 字段 starttime）。 */
export function parseLinuxProcStatStartTime(statContent) {
  if (typeof statContent !== 'string' || !statContent) return '';
  const closeParen = statContent.lastIndexOf(')');
  if (closeParen < 0) return '';
  const fields = statContent.slice(closeParen + 1).trim().split(/\s+/);
  // 末 ')' 后依次为: [0]=state(f3), [1]=ppid(f4), ..., [19]=starttime(f22)
  const st = fields[19];
  return st && /^\d+$/.test(st) ? st : '';
}

/** 采集目标 PID 的平台归属元数据（macOS 分离 ps + LC_ALL=C；Linux /proc；Win Get-CimInstance + GetOwnerSid）。 */
export async function inspectProcessIdentity(pid, { platform = process.platform } = {}) {
  if (!Number.isInteger(pid) || pid <= 1 || !isPidAlive(pid)) {
    return null;
  }

  if (platform === 'darwin') {
    const env = { ...process.env, LC_ALL: 'C' };
    try {
      const [metaRes, commRes, argsRes] = await Promise.all([
        execFileP('/bin/ps', ['-o', 'uid=,lstart=', '-p', String(pid)], { timeout: 2500, env }),
        execFileP('/bin/ps', ['-o', 'comm=', '-p', String(pid)], { timeout: 2500, env }),
        execFileP('/bin/ps', ['-ww', '-o', 'args=', '-p', String(pid)], { timeout: 2500, maxBuffer: 512 * 1024, env }),
      ]);
      const metaLine = String(metaRes.stdout || '').trim();
      const comm = String(commRes.stdout || '').trim();
      const args = String(argsRes.stdout || '').trim();
      const m = metaLine.match(/^(\d+)\s+(.+)$/);
      if (!m || !comm || !args) return null;
      const uid = Number(m[1]);
      const startTime = m[2].trim();
      if (!Number.isInteger(uid) || !startTime) return null;
      return {
        pid,
        uid,
        sid: null,
        startTime,
        comm,
        commBase: path.basename(comm).toLowerCase(),
        args,
        argv: null,
      };
    } catch {
      return null;
    }
  }

  if (platform === 'linux') {
    try {
      const statusText = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const uidMatch = statusText.match(/^Uid:\s+(\d+)/m);
      const uid = uidMatch ? Number(uidMatch[1]) : null;
      const statText = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const startTime = parseLinuxProcStatStartTime(statText);
      const cmdRaw = fs.readFileSync(`/proc/${pid}/cmdline`);
      const argv = cmdRaw.toString('utf8').split('\0').filter((s, idx, arr) => !(idx === arr.length - 1 && s === ''));
      if (!Number.isInteger(uid) || !startTime || argv.length === 0) return null;
      const comm = argv[0];
      return {
        pid,
        uid,
        sid: null,
        startTime,
        comm,
        commBase: path.basename(comm).toLowerCase(),
        args: argv.join(' '),
        argv,
      };
    } catch {
      return null;
    }
  }

  if (platform === 'win32') {
    const ps = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$OutputEncoding = [System.Text.Encoding]::UTF8',
      '$ErrorActionPreference = "Stop"',
      '$curSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
      `$proc = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"`,
      'if (-not $proc) { "NONE"; exit 0 }',
      '$sidRes = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction SilentlyContinue',
      '$cMs = if ($proc.CreationDate) { [int64]([DateTimeOffset]$proc.CreationDate).ToUnixTimeMilliseconds() } else { 0 }',
      '[PSCustomObject]@{ CurSid = $curSid; Pid = $proc.ProcessId; Sid = [string]$sidRes.Sid; Exe = [string]$proc.ExecutablePath; Cmd = [string]$proc.CommandLine; CreatedMs = $cMs } | ConvertTo-Json -Compress',
    ].join('; ');
    try {
      const { stdout } = await execFileP(
        powershellExePath(process.env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { timeout: 6000, windowsHide: true, maxBuffer: 512 * 1024 },
      );
      const raw = String(stdout || '').trim();
      if (!raw || raw === 'NONE') return null;
      const data = parseSafeJson(raw);
      const createdMs = Number(data?.CreatedMs || 0);
      const curSid = String(data?.CurSid || '');
      const sid = String(data?.Sid || '');
      const exe = String(data?.Exe || '');
      const cmd = String(data?.Cmd || '');
      // 缺失有效 CreationDate / SID 一律 Fail-Closed
      if (!curSid || !sid || !Number.isFinite(createdMs) || createdMs <= 0 || !exe || !cmd) return null;
      return {
        pid,
        uid: null,
        sid,
        curSid,
        startTime: String(createdMs),
        createdMs,
        comm: exe,
        commBase: path.win32.basename(exe).toLowerCase(),
        args: cmd,
        argv: parseQuotedCommandLine(cmd),
      };
    } catch {
      return null;
    }
  }

  return null;
}

/** 4 重进程归属核验：活 PID + 同 UID/SID 与 startTime + 合法浏览器主进程（排除 --type=）+ 精确全等 --user-data-dir=<profileDir>。 */
export async function verifyManagedProfileProcess(pid, profileDir, {
  allowedBasenames = DEFAULT_ALLOWED_BROWSER_BASENAMES,
  platform = process.platform,
  identityOverride = null,
} = {}) {
  const allowSet = allowedBasenames instanceof Set
    ? allowedBasenames
    : new Set(Array.from(allowedBasenames || []).map((s) => String(s).toLowerCase()));

  const ident = identityOverride || await inspectProcessIdentity(pid, { platform });
  if (!ident || !ident.startTime) {
    return { ok: false, reason: 'not_alive_or_unreadable', profileOk: false };
  }

  if (platform === 'win32') {
    if (!ident.sid || !ident.curSid || ident.sid !== ident.curSid) {
      return { ok: false, reason: 'sid_mismatch', profileOk: false };
    }
  } else {
    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (expectedUid !== null && ident.uid !== expectedUid) {
      return { ok: false, reason: 'uid_mismatch', profileOk: false };
    }
  }

  if (!ident.commBase || !allowSet.has(ident.commBase)) {
    return { ok: false, reason: 'binary_mismatch', commBase: ident.commBase, profileOk: false };
  }

  const profileOk = Array.isArray(ident.argv)
    ? matchesProfileDirInArgv(ident.argv, profileDir, { platform })
    : matchesProfileDirInPosixArgs(ident.args, profileDir, { platform });

  if (!profileOk) {
    return { ok: false, reason: 'profile_mismatch', commBase: ident.commBase, profileOk: false };
  }

  return {
    ok: true,
    pid: ident.pid,
    uid: ident.uid,
    sid: ident.sid,
    startTime: ident.startTime,
    commBase: ident.commBase,
    profileDir,
    profileOk: true,
  };
}

/** 全进程精确扫描当前用户下全部归属目标 profileDir 的受管浏览器主进程（扫描异常 Fail-Closed 返回 ok: false）。 */
export async function scanManagedProfileProcesses(profileDir, {
  allowedBasenames = DEFAULT_ALLOWED_BROWSER_BASENAMES,
  platform = process.platform,
} = {}) {
  const allowSet = allowedBasenames instanceof Set
    ? allowedBasenames
    : new Set(Array.from(allowedBasenames || []).map((s) => String(s).toLowerCase()));

  if (platform === 'darwin') {
    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const env = { ...process.env, LC_ALL: 'C' };
    try {
      const { stdout } = await execFileP('/bin/ps', ['-axo', 'pid=,uid=,comm='], {
        timeout: 4000,
        maxBuffer: 2 * 1024 * 1024,
        env,
      });
      const candidatePids = [];
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
        if (!m) continue;
        const pid = Number(m[1]);
        const uid = Number(m[2]);
        const comm = m[3].trim();
        if (!Number.isInteger(pid) || pid <= 1) continue;
        if (expectedUid !== null && uid !== expectedUid) continue;
        const base = path.basename(comm).toLowerCase();
        if (!allowSet.has(base)) continue;
        candidatePids.push(pid);
      }
      const matched = [];
      for (const pid of candidatePids) {
        const v = await verifyManagedProfileProcess(pid, profileDir, { allowedBasenames: allowSet, platform });
        if (v.ok) matched.push(v);
      }
      return { ok: true, processes: matched };
    } catch (err) {
      return { ok: false, error: err?.message || 'ps scan failed', processes: [] };
    }
  }

  if (platform === 'linux') {
    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : null;
    try {
      const entries = fs.readdirSync('/proc');
      const matched = [];
      for (const name of entries) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        if (pid <= 1) continue;
        let cmdRaw;
        try {
          cmdRaw = fs.readFileSync(`/proc/${pid}/cmdline`);
        } catch {
          continue;
        }
        const argv = cmdRaw.toString('utf8').split('\0').filter((s, idx, arr) => !(idx === arr.length - 1 && s === ''));
        if (argv.length === 0) continue;
        const commBase = path.basename(argv[0]).toLowerCase();
        if (!allowSet.has(commBase)) continue;
        if (!matchesProfileDirInArgv(argv, profileDir, { platform: 'linux' })) continue;
        const v = await verifyManagedProfileProcess(pid, profileDir, { allowedBasenames: allowSet, platform: 'linux' });
        if (v.ok && (expectedUid === null || v.uid === expectedUid)) matched.push(v);
      }
      return { ok: true, processes: matched };
    } catch (err) {
      return { ok: false, error: err?.message || '/proc scan failed', processes: [] };
    }
  }

  if (platform === 'win32') {
    const ps = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$OutputEncoding = [System.Text.Encoding]::UTF8',
      '$ErrorActionPreference = "Stop"',
      '$curSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
      '$procs = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -match "--user-data-dir" -and $_.CommandLine -notmatch "--type=" })',
      '$rows = @()',
      'foreach ($p in $procs) {',
      '  $sidRes = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction SilentlyContinue',
      '  $cMs = if ($p.CreationDate) { [int64]([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } else { 0 }',
      '  $rows += [PSCustomObject]@{ Pid = $p.ProcessId; Sid = [string]$sidRes.Sid; Exe = [string]$p.ExecutablePath; Cmd = [string]$p.CommandLine; CreatedMs = $cMs }',
      '}',
      '[PSCustomObject]@{ CurSid = $curSid; Rows = $rows } | ConvertTo-Json -Depth 4 -Compress',
    ].join('; ');
    try {
      const { stdout } = await execFileP(
        powershellExePath(process.env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      );
      const raw = String(stdout || '').trim();
      if (!raw) return { ok: true, processes: [] };
      const data = parseSafeJson(raw);
      const curSid = String(data?.CurSid || '');
      if (!curSid) return { ok: false, error: 'missing CurSid', processes: [] };
      const rows = Array.isArray(data?.Rows) ? data.Rows : (data?.Rows ? [data.Rows] : []);
      const matched = [];
      for (const row of rows) {
        const pid = Number(row?.Pid);
        const sid = String(row?.Sid || '');
        const exe = String(row?.Exe || '');
        const cmd = String(row?.Cmd || '');
        const createdMs = Number(row?.CreatedMs || 0);
        if (!Number.isInteger(pid) || pid <= 1 || !sid || sid !== curSid || !Number.isFinite(createdMs) || createdMs <= 0) continue;
        const commBase = path.win32.basename(exe).toLowerCase();
        if (!allowSet.has(commBase)) continue;
        const argv = parseQuotedCommandLine(cmd);
        if (!matchesProfileDirInArgv(argv, profileDir, { platform: 'win32' })) continue;
        matched.push({
          ok: true,
          pid,
          uid: null,
          sid,
          startTime: String(createdMs),
          commBase,
          profileDir,
          profileOk: true,
        });
      }
      return { ok: true, processes: matched };
    } catch (err) {
      return { ok: false, error: err?.message || 'Win32_Process scan failed', processes: [] };
    }
  }

  return { ok: false, error: `unsupported platform ${platform}`, processes: [] };
}

/** O_NOFOLLOW 安全读取 DevToolsActivePort（minMtimeMs = 0 表示允许读取已有残留进程创建的端口文件）。 */
export function readDevToolsPortFileNoFollow(profileDir, minMtimeMs = 0) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  let fd;
  try {
    fd = fs.openSync(portFile, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > 4096) return null;
    if (minMtimeMs > 0 && st.mtimeMs < minMtimeMs) return null;
    const buf = Buffer.allocUnsafe(st.size);
    const n = fs.readSync(fd, buf, 0, st.size, 0);
    const lines = buf.subarray(0, n).toString('utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (lines.length < 2) return null;
    const port = Number(lines[0]);
    const wsPath = lines[1];
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
    if (!WS_PATH_RE.test(wsPath)) return null;
    return { port, wsPath };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      throw new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', 'DevToolsActivePort 为符号链接，拒绝连接');
    }
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** 按白名单严格核验文件类型后清理专属档案锁与调试端口文件。 */
export function cleanupProfileLockFiles(profileDir, { platform = process.platform, homeOverride = null } = {}) {
  const dirState = assertSafeProfileDirectory(profileDir, { homeOverride });
  if (!dirState.exists) return { cleaned: [] };

  const cleaned = [];
  const checkAndUnlink = (name, typePredicate, label) => {
    const full = path.join(profileDir, name);
    let lst;
    try {
      lst = fs.lstatSync(full);
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', `无法检查锁文件 ${label}`);
    }
    if (!typePredicate(lst)) {
      throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', `检测到类型异常的锁文件 ${label}，拒绝清理`);
    }
    try {
      fs.unlinkSync(full);
      cleaned.push(name);
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES') {
        throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', `专属浏览器锁文件 ${label} 正被占用，无法释放`);
      }
      throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', `清理锁文件 ${label} 失败`);
    }
  };

  if (platform === 'win32') {
    checkAndUnlink('lockfile', (st) => st.isFile() && !st.isSymbolicLink(), 'lockfile');
    checkAndUnlink('DevToolsActivePort', (st) => st.isFile() && !st.isSymbolicLink(), 'DevToolsActivePort');
  } else {
    checkAndUnlink('SingletonLock', (st) => st.isSymbolicLink(), 'SingletonLock');
    checkAndUnlink('SingletonCookie', (st) => st.isSymbolicLink() || st.isFile(), 'SingletonCookie');
    checkAndUnlink('SingletonSocket', (st) => st.isSocket() || st.isSymbolicLink() || st.isFile(), 'SingletonSocket');
    checkAndUnlink('DevToolsActivePort', (st) => st.isFile() && !st.isSymbolicLink(), 'DevToolsActivePort');
  }
  return { cleaned };
}

/** 仅清理旧 DevToolsActivePort（启动新进程前调用）。 */
export function removeOldDevToolsPortFile(profileDir) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  let lst;
  try {
    lst = fs.lstatSync(portFile);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', '无法检查旧调试端口文件');
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', '检测到非法 DevToolsActivePort，拒绝启动');
  }
  try {
    fs.unlinkSync(portFile);
  } catch {
    throw new ManagedBrowserError(502, 'MB_LAUNCH_FAILED', '无法清理旧 DevToolsActivePort 文件');
  }
}

/** 轮询验证已识别进程是否退出（结合 startTime 防 PID 复用误判仍存活）。 */
export async function waitForVerifiedProcessExit(procInfo, {
  timeoutMs = GRACEFUL_CLOSE_TIMEOUT_MS,
  platform = process.platform,
} = {}) {
  const pid = procInfo?.pid;
  const origStart = procInfo?.startTime || '';
  if (!Number.isInteger(pid) || pid <= 1) return true;

  const deadline = Date.now() + timeoutMs;
  let checks = 0;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    checks += 1;
    // 每隔几次轮询复核 startTime：若 startTime 已变说明原进程已死、PID 已被新进程复用
    if (origStart && checks % 5 === 0) {
      const cur = await inspectProcessIdentity(pid, { platform });
      if (!cur || cur.startTime !== origStart) return true;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  if (!isPidAlive(pid)) return true;
  if (origStart) {
    const cur = await inspectProcessIdentity(pid, { platform });
    if (!cur || cur.startTime !== origStart) return true;
  }
  return false;
}

/**
 * 温和终止 → 等待 3000ms → 强杀前二次复核 (pid, startTime, profileDir) → 强杀等 1000ms。
 * 二次复核不通过时立即中止强杀，绝不误杀 PID 复用进程。
 */
export async function terminateVerifiedProfileProcess(procInfo, profileDir, {
  allowedBasenames = DEFAULT_ALLOWED_BROWSER_BASENAMES,
  gracefulTimeoutMs = GRACEFUL_CLOSE_TIMEOUT_MS,
  forceKillWaitMs = FORCE_KILL_WAIT_MS,
  platform = process.platform,
  skipGracefulSignal = false,
} = {}) {
  const pid = procInfo?.pid;
  if (!Number.isInteger(pid) || pid <= 1) return { exited: true, recheckFailed: false };

  if (!skipGracefulSignal) {
    if (platform === 'win32') {
      await new Promise((resolve) => {
        try {
          const killer = spawn(taskkillExePath(process.env), ['/T', '/PID', String(pid)], {
            shell: false,
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.once('exit', () => resolve());
          killer.once('error', () => resolve());
          setTimeout(resolve, gracefulTimeoutMs).unref?.();
        } catch {
          resolve();
        }
      });
    } else {
      try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
    }
  }

  const exitedGracefully = await waitForVerifiedProcessExit(procInfo, {
    timeoutMs: gracefulTimeoutMs,
    platform,
  });
  if (exitedGracefully) {
    return { exited: true, recheckFailed: false };
  }

  // 强杀前强制二次复核 (pid, startTime, profileDir)
  const recheck = await verifyManagedProfileProcess(pid, profileDir, { allowedBasenames, platform });
  if (!recheck.ok || (procInfo.startTime && recheck.startTime !== procInfo.startTime)) {
    return { exited: !isPidAlive(pid), recheckFailed: true };
  }

  if (platform === 'win32') {
    await new Promise((resolve) => {
      try {
        const killer = spawn(taskkillExePath(process.env), ['/T', '/F', '/PID', String(pid)], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.once('exit', () => resolve());
        killer.once('error', () => resolve());
        setTimeout(resolve, forceKillWaitMs + 1000).unref?.();
      } catch {
        resolve();
      }
    });
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }

  const exitedAfterForce = await waitForVerifiedProcessExit(procInfo, {
    timeoutMs: forceKillWaitMs,
    platform,
  });
  return { exited: exitedAfterForce, recheckFailed: false };
}

/** 发现专属目录当前锁状态与全部占用本目录的受管浏览器主进程（支持 POSIX 软链与三平台全进程兜底）。 */
export async function discoverProfileLockState(profileDir, {
  allowedBasenames = DEFAULT_ALLOWED_BROWSER_BASENAMES,
  homeOverride = null,
  platform = process.platform,
} = {}) {
  const dirState = assertSafeProfileDirectory(profileDir, { homeOverride });
  if (!dirState.exists) {
    return { status: 'clean', processes: [], devToolsPort: null, lockFilesPresent: false };
  }

  const hasAnyLockFile = () => {
    const names = platform === 'win32'
      ? ['lockfile', 'DevToolsActivePort']
      : ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort'];
    return names.some((n) => {
      try {
        fs.lstatSync(path.join(profileDir, n));
        return true;
      } catch {
        return false;
      }
    });
  };

  let verifiedFromLock = null;
  let needFullScan = false;

  if (platform === 'win32') {
    needFullScan = true;
  } else {
    const lockPath = path.join(profileDir, 'SingletonLock');
    let lst = null;
    try {
      lst = fs.lstatSync(lockPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', '无法读取专属档案锁状态');
      }
    }

    if (!lst) {
      // 无 SingletonLock，但可能残留 SingletonSocket/SingletonCookie 或活进程
      needFullScan = true;
    } else if (!lst.isSymbolicLink()) {
      throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', '专属档案 SingletonLock 类型异常（非符号链接）');
    } else {
      let target = '';
      try {
        target = fs.readlinkSync(lockPath);
      } catch {
        needFullScan = true;
      }
      if (!needFullScan) {
        const parsed = parsePosixSingletonLockTarget(target);
        if (!parsed || parsed.lockHost !== os.hostname()) {
          // 主机名不一致或格式异常 → 不动目标 PID，转入同用户全进程扫描兜底
          needFullScan = true;
        } else if (isPidAlive(parsed.pid)) {
          const check = await verifyManagedProfileProcess(parsed.pid, profileDir, { allowedBasenames, platform });
          if (check.ok) {
            verifiedFromLock = check;
          } else if (check.reason === 'profile_mismatch' || check.reason === 'uid_mismatch') {
            // 锁指向活跃中的其他目录/其他用户浏览器进程（绝不误杀外部日常浏览器，明确报锁冲突）
            throw new ManagedBrowserError(
              409,
              'MB_PROFILE_LOCK_CONFLICT',
              '专属浏览器档案锁被非目标目录的浏览器进程占用，拒绝覆写或终止外部浏览器',
            );
          } else {
            // 场景 C：锁指向活 PID 但为非浏览器无关进程（如 PID 复用）→ 严禁发信号，全进程扫描确认后安全清死锁
            needFullScan = true;
          }
        } else {
          // 锁指向已死 PID → 仍做一次快速确认避免并存孤儿
          needFullScan = true;
        }
      }
    }
  }

  const processes = [];
  const seenPids = new Set();
  if (verifiedFromLock) {
    processes.push(verifiedFromLock);
    seenPids.add(verifiedFromLock.pid);
  }

  if (needFullScan || hasAnyLockFile()) {
    const scan = await scanManagedProfileProcesses(profileDir, { allowedBasenames, platform });
    if (!scan.ok) {
      // 若已从锁明确确认有效受管进程，可继续；否则 Fail-Closed 返 409 MB_PROFILE_LOCK_CONFLICT
      if (processes.length === 0 && hasAnyLockFile()) {
        throw new ManagedBrowserError(409, 'MB_PROFILE_LOCK_CONFLICT', '无法安全核验专属浏览器档案锁归属，拒绝强制清理');
      }
    } else {
      for (const p of scan.processes) {
        if (!seenPids.has(p.pid)) {
          seenPids.add(p.pid);
          processes.push(p);
        }
      }
    }
  }

  const devToolsPort = readDevToolsPortFileNoFollow(profileDir, 0);
  const lockFilesPresent = hasAnyLockFile();

  if (processes.length > 0) {
    return { status: 'occupied', processes, devToolsPort, lockFilesPresent };
  }
  if (lockFilesPresent) {
    return { status: 'stale_lock', processes: [], devToolsPort, lockFilesPresent: true };
  }
  return { status: 'clean', processes: [], devToolsPort: null, lockFilesPresent: false };
}

// ── 三平台监听端口归属校验（统一放行 127.0.0.1 与 ::1，并返回 listenHost）───────

/** 解析 Linux /proc/net/tcp 或 /proc/net/tcp6 监听记录，严格仅放行回环地址（IPv4 127.0.0.1 / IPv6 ::1 或 ::ffff:127.0.0.1）。 */
export function parseLinuxProcNetTcp(content, port, isIpv6 = false) {
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  const lines = String(content || '').split(/\r?\n/).slice(1);
  const inodes = new Set();
  let sawNonLoopback = false;
  let sawIpv4 = false;
  let sawIpv6Pure = false;
  const V6_LOOPBACK = '00000000000000000000000001000000'; // ::1
  const V6_MAPPED_V4 = '0000000000000000FFFF00000100007F'; // ::ffff:127.0.0.1

  for (const line of lines) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    const [localHexIpRaw, localHexPortRaw] = String(cols[1] || '').split(':');
    const localHexIp = String(localHexIpRaw || '').toUpperCase();
    const localHexPort = String(localHexPortRaw || '').toUpperCase();
    const state = String(cols[3] || '').toUpperCase();
    if (localHexPort !== hexPort || state !== '0A') continue; // 0A = TCP_LISTEN
    if (isIpv6) {
      if (localHexIp === V6_LOOPBACK) {
        sawIpv6Pure = true;
      } else if (localHexIp === V6_MAPPED_V4) {
        sawIpv4 = true;
      } else {
        sawNonLoopback = true;
        break;
      }
    } else if (localHexIp === '0100007F') {
      sawIpv4 = true;
    } else {
      sawNonLoopback = true;
      break;
    }
    if (cols[9] && /^\d+$/.test(cols[9])) inodes.add(cols[9]);
  }
  return { inodes, sawNonLoopback, sawIpv4, sawIpv6Pure };
}

export function isWinProcessCreatedAfterSpawn(createdMs, spawnStartMs) {
  // 缺失有效 CreationDate 时严格 Fail-Closed，杜绝 PID 复用绕过
  if (!Number.isFinite(createdMs) || createdMs <= 0) return false;
  if (!Number.isFinite(spawnStartMs) || spawnStartMs <= 0) return true;
  return createdMs >= spawnStartMs - 10_000;
}

/** 解析 Linux /proc/net/tcp + /proc/net/tcp6 与 /proc/<pid>/fd + status 校验回环监听端口与当前用户 UID/进程树归属。 */
export function verifyLinuxPortOwnership(port, rootPid) {
  try {
    const v4 = parseLinuxProcNetTcp(fs.readFileSync('/proc/net/tcp', 'utf8'), port, false);
    if (v4.sawNonLoopback) return { ok: false, listenHost: null };
    const listenInodes = new Set(v4.inodes);
    let sawIpv4 = v4.sawIpv4;
    let sawIpv6Pure = false;
    try {
      const v6 = parseLinuxProcNetTcp(fs.readFileSync('/proc/net/tcp6', 'utf8'), port, true);
      if (v6.sawNonLoopback) return { ok: false, listenHost: null };
      for (const ino of v6.inodes) listenInodes.add(ino);
      if (v6.sawIpv4) sawIpv4 = true;
      if (v6.sawIpv6Pure) sawIpv6Pure = true;
    } catch (e) {
      if (e?.code !== 'ENOENT') return { ok: false, listenHost: null };
    }
    if (listenInodes.size === 0) return { ok: false, listenHost: null };

    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const ppidCache = new Map();
    const readProcStatus = (pid) => {
      try {
        const text = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
        const uidM = text.match(/^Uid:\s+(\d+)/m);
        const ppidM = text.match(/^PPid:\s+(\d+)/m);
        return {
          uid: uidM ? Number(uidM[1]) : null,
          ppid: ppidM ? Number(ppidM[1]) : null,
        };
      } catch {
        return null;
      }
    };
    const belongsToTree = (pid) => {
      let cur = pid;
      for (let hop = 0; hop < 12 && Number.isInteger(cur) && cur > 1; hop += 1) {
        if (cur === rootPid) return true;
        if (!ppidCache.has(cur)) {
          const st = readProcStatus(cur);
          ppidCache.set(cur, st?.ppid ?? 0);
        }
        cur = ppidCache.get(cur) || 0;
      }
      return false;
    };

    const procEnts = fs.readdirSync('/proc');
    const matchedInodes = new Set();
    for (const name of procEnts) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      let fds;
      try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
      let ownsAny = false;
      for (const fdName of fds) {
        let link;
        try { link = fs.readlinkSync(`/proc/${pid}/fd/${fdName}`); } catch { continue; }
        const m = link.match(/^socket:\[(\d+)\]$/);
        if (m && listenInodes.has(m[1])) {
          ownsAny = true;
          matchedInodes.add(m[1]);
        }
      }
      if (ownsAny) {
        const st = readProcStatus(pid);
        if (!st) return { ok: false, listenHost: null };
        if (expectedUid !== null && st.uid !== expectedUid) return { ok: false, listenHost: null };
        if (!belongsToTree(pid)) return { ok: false, listenHost: null };
      }
    }
    if (matchedInodes.size !== listenInodes.size) return { ok: false, listenHost: null };
    return { ok: true, listenHost: sawIpv4 ? '127.0.0.1' : (sawIpv6Pure ? '[::1]' : '127.0.0.1') };
  } catch {
    return { ok: false, listenHost: null };
  }
}

/**
 * OS 级校验监听端口仅绑定 127.0.0.1 或 ::1 且归属 ownerPid 进程树与当前用户 UID/SID。
 * 校验通过时返回 `{ ok: true, listenHost: '127.0.0.1' | '[::1]' }`，否则 `{ ok: false, listenHost: null }`。
 */
export async function verifyListeningPortOwnership(port, ownerPid, spawnStartMs = 0) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !Number.isInteger(ownerPid) || ownerPid <= 1) {
    return { ok: false, listenHost: null };
  }

  if (process.platform === 'darwin') {
    let stdout;
    try {
      const res = await execFileP('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pRnu'], {
        timeout: 3000,
        maxBuffer: 256 * 1024,
      });
      stdout = String(res.stdout || '');
    } catch {
      return { ok: false, listenHost: null };
    }
    const records = [];
    let cur = null;
    for (const line of stdout.split(/\r?\n/)) {
      if (!line) continue;
      const tag = line[0];
      const val = line.slice(1);
      if (tag === 'p') {
        if (cur) records.push(cur);
        cur = { pid: Number(val), ppid: null, uid: null, names: [] };
      } else if (cur) {
        if (tag === 'R') cur.ppid = Number(val);
        else if (tag === 'u') cur.uid = Number(val);
        else if (tag === 'n') cur.names.push(val);
      }
    }
    if (cur) records.push(cur);
    if (records.length === 0) return { ok: false, listenHost: null };

    const expectedUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const expectedV4 = `127.0.0.1:${port}`;
    const expectedV6 = `[::1]:${port}`;
    let sawV4 = false;
    let sawV6 = false;
    const inTreeCache = new Map([[ownerPid, true]]);

    const belongsToTree = async (pid, ppid) => {
      if (inTreeCache.has(pid)) return inTreeCache.get(pid);
      if (ppid === ownerPid) {
        inTreeCache.set(pid, true);
        return true;
      }
      let curPid = ppid;
      for (let hop = 0; hop < 8 && Number.isInteger(curPid) && curPid > 1; hop += 1) {
        if (curPid === ownerPid) {
          inTreeCache.set(pid, true);
          return true;
        }
        try {
          const { stdout: psOut } = await execFileP('/bin/ps', ['-o', 'ppid=', '-p', String(curPid)], { timeout: 1000 });
          curPid = Number(String(psOut || '').trim());
        } catch {
          break;
        }
      }
      inTreeCache.set(pid, false);
      return false;
    };

    for (const rec of records) {
      if (expectedUid !== null && rec.uid !== expectedUid) return { ok: false, listenHost: null };
      if (rec.names.length === 0) return { ok: false, listenHost: null };
      for (const n of rec.names) {
        if (n === expectedV4) sawV4 = true;
        else if (n === expectedV6) sawV6 = true;
        else return { ok: false, listenHost: null };
      }
      if (!(await belongsToTree(rec.pid, rec.ppid))) return { ok: false, listenHost: null };
    }
    return { ok: true, listenHost: sawV4 ? '127.0.0.1' : (sawV6 ? '[::1]' : '127.0.0.1') };
  }

  if (process.platform === 'win32') {
    const ps = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$OutputEncoding = [System.Text.Encoding]::UTF8',
      '$ErrorActionPreference = "Stop"',
      `$conns = @(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction Stop)`,
      'if ($conns.Count -eq 0) { "EMPTY"; exit 0 }',
      '$curSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
      '$allProcs = Get-CimInstance Win32_Process',
      '$parentList = $allProcs | ForEach-Object { [PSCustomObject]@{ Pid = $_.ProcessId; PPid = $_.ParentProcessId } }',
      '$ownPids = @($conns | Select-Object -ExpandProperty OwningProcess -Unique)',
      '$owners = @()',
      'foreach ($op in $ownPids) {',
      '  $proc = $allProcs | Where-Object { $_.ProcessId -eq $op } | Select-Object -First 1',
      '  if (-not $proc) { continue }',
      '  $sidRes = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction SilentlyContinue',
      '  $cMs = if ($proc.CreationDate) { [int64]([DateTimeOffset]$proc.CreationDate).ToUnixTimeMilliseconds() } else { 0 }',
      '  $owners += [PSCustomObject]@{ Pid = $op; Sid = [string]$sidRes.Sid; CreatedMs = $cMs }',
      '}',
      '[PSCustomObject]@{ CurSid = $curSid; Conns = ($conns | Select-Object LocalAddress,OwningProcess); Procs = $parentList; Owners = $owners } | ConvertTo-Json -Depth 4 -Compress',
    ].join('; ');
    try {
      const { stdout } = await execFileP(
        powershellExePath(process.env),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { timeout: 6000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      );
      const raw = String(stdout || '').trim();
      if (!raw || raw === 'EMPTY') return { ok: false, listenHost: null };
      const data = parseSafeJson(raw);
      const curSid = String(data?.CurSid || '');
      const conns = Array.isArray(data?.Conns) ? data.Conns : (data?.Conns ? [data.Conns] : []);
      const procs = Array.isArray(data?.Procs) ? data.Procs : [];
      const owners = Array.isArray(data?.Owners) ? data.Owners : (data?.Owners ? [data.Owners] : []);
      if (conns.length === 0 || !curSid) return { ok: false, listenHost: null };
      const parentMap = new Map();
      for (const p of procs) parentMap.set(Number(p.Pid), Number(p.PPid));
      const ownerMap = new Map();
      for (const o of owners) {
        ownerMap.set(Number(o.Pid), { sid: String(o.Sid || ''), createdMs: Number(o.CreatedMs || 0) });
      }
      let sawV4 = false;
      let sawV6 = false;
      for (const c of conns) {
        const addr = String(c.LocalAddress || '');
        if (addr === '127.0.0.1') sawV4 = true;
        else if (addr === '::1') sawV6 = true;
        else return { ok: false, listenHost: null };
        const ownPid = Number(c.OwningProcess);
        const ownerMeta = ownerMap.get(ownPid);
        if (!ownerMeta || ownerMeta.sid !== curSid) return { ok: false, listenHost: null };
        if (!isWinProcessCreatedAfterSpawn(ownerMeta.createdMs, spawnStartMs)) {
          return { ok: false, listenHost: null };
        }
        let curPid = ownPid;
        let ok = false;
        for (let hop = 0; hop < 12 && curPid > 0; hop += 1) {
          if (curPid === ownerPid) { ok = true; break; }
          curPid = parentMap.get(curPid) || 0;
        }
        if (!ok) return { ok: false, listenHost: null };
      }
      return { ok: true, listenHost: sawV4 ? '127.0.0.1' : (sawV6 ? '[::1]' : '127.0.0.1') };
    } catch {
      return { ok: false, listenHost: null };
    }
  }

  return verifyLinuxPortOwnership(port, ownerPid);
}
