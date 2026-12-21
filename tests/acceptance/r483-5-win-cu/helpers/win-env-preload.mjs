// 模拟 win32 操作系统边界的预加载脚本（仅拦截 Node 标准库边界，不导入任何项目源码）。
// 仅在测试启动隔离后端子进程 server/index.js 时通过 NODE_OPTIONS="--import=..." 载入。
import os from 'node:os';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import util from 'node:util';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const fakeHome = process.env.HOME;
if (!fakeHome) throw new Error('win-env-preload: 缺少隔离 HOME，拒绝启动');

const scenarioFile = process.env.R483_WIN_SCENARIO || '';
const fsLogFile = process.env.R483_WIN_FS_LOG || '';
const cmdLogFile = process.env.R483_WIN_CMD_LOG || '';
const pipeDir = path.join(fakeHome, '.r483p');

function readScenario() {
  if (!scenarioFile) return {};
  try { return JSON.parse(fs.readFileSync(scenarioFile, 'utf8')); } catch { return {}; }
}

function appendLog(file, entry) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
  } catch { /* ignore */ }
}

// 1. 平台与家目录隔离（默认 win32；可按场景文件在夹具预置工作区信任时临时切回 darwin 以绕过 macOS 上无盘符路径的 workspace-trust 限制）
const getSimPlatform = () => readScenario().platform || 'win32';
Object.defineProperty(process, 'platform', { get: getSimPlatform, configurable: true });
const realUserInfo = os.userInfo.bind(os);
os.platform = () => getSimPlatform();
os.homedir = () => fakeHome;
os.userInfo = (...args) => ({ ...realUserInfo(...args), homedir: fakeHome });

// 2. Windows 虚拟文件路径判定与拦截（仅匹配 Windows 盘符路径，POSIX 路径完全透传；
//    若 macOS 物理路径被 path.win32 翻成单反斜杠如 \private\tmp\...，还原为 POSIX 路径透传）
const WIN_DRIVE_RE = /^(?:\\\\\?\\)?[A-Za-z]:[\\/]/;
const WIN_PIPE_RE = /^\\\\\.\\pipe\\(.+)$/i;
const FLIPPED_POSIX_RE = /^\\(?!\\)(?:private|tmp|var|Users|opt|usr)\\/;

function unflipPosixPath(p) {
  if (typeof p === 'string' && FLIPPED_POSIX_RE.test(p)) {
    return p.replace(/\\/g, '/');
  }
  return p;
}

function normWinKey(p) {
  let s = String(p || '').trim().replace(/\//g, '\\');
  if (/^\\\\\?\\[A-Za-z]:\\/.test(s)) s = s.slice(4);
  s = s.replace(/\\+/g, '\\');
  while (s.length > 2 && /[\\.\s]$/.test(s)) s = s.slice(0, -1);
  return s.toLowerCase();
}

function lookupVirtualFile(p) {
  const sc = readScenario();
  const map = sc.virtualFiles || {};
  const target = normWinKey(p);
  for (const [k, v] of Object.entries(map)) {
    if (normWinKey(k) === target) {
      return typeof v === 'string' ? v : k;
    }
  }
  return null;
}

function mapPipePath(p) {
  const m = typeof p === 'string' ? p.match(WIN_PIPE_RE) : null;
  if (!m) return null;
  const h = crypto.createHash('sha1').update(m[1].toLowerCase()).digest('hex').slice(0, 12);
  try { realMkdirSync(pipeDir, { recursive: true }); } catch { /* ignore */ }
  return path.join(pipeDir, `p-${h}.sock`);
}

const realMkdirSync = fs.mkdirSync.bind(fs);
const realExistsSync = fs.existsSync.bind(fs);
const realStatSync = fs.statSync.bind(fs);
const realLstatSync = fs.lstatSync.bind(fs);
const realRealpathSync = fs.realpathSync.bind(fs);
const realRealpathNative = fs.realpathSync.native ? fs.realpathSync.native.bind(fs.realpathSync) : null;

function enoent(p) {
  const e = new Error(`ENOENT: no such file or directory, stat '${p}'`);
  e.code = 'ENOENT';
  return e;
}

function makeFakeStat() {
  const now = new Date();
  return {
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    size: 4096,
    mode: 0o100755,
    mtimeMs: now.getTime(),
    mtime: now,
  };
}

fs.existsSync = function patchedExistsSync(p) {
  if (typeof p === 'string') {
    const mappedPipe = mapPipePath(p);
    if (mappedPipe) return realExistsSync(mappedPipe);
    if (WIN_DRIVE_RE.test(p)) {
      appendLog(fsLogFile, { op: 'existsSync', path: p });
      return lookupVirtualFile(p) !== null;
    }
    p = unflipPosixPath(p);
  }
  return realExistsSync(p);
};

fs.statSync = function patchedStatSync(p, opts) {
  if (typeof p === 'string' && WIN_DRIVE_RE.test(p)) {
    appendLog(fsLogFile, { op: 'statSync', path: p });
    const hit = lookupVirtualFile(p);
    if (hit !== null) return makeFakeStat();
    if (opts && opts.throwIfNoEntry === false) return undefined;
    throw enoent(p);
  }
  return realStatSync(unflipPosixPath(p), opts);
};

fs.lstatSync = function patchedLstatSync(p, opts) {
  if (typeof p === 'string' && WIN_DRIVE_RE.test(p)) {
    appendLog(fsLogFile, { op: 'lstatSync', path: p });
    const hit = lookupVirtualFile(p);
    if (hit !== null) return makeFakeStat();
    if (opts && opts.throwIfNoEntry === false) return undefined;
    throw enoent(p);
  }
  return realLstatSync(unflipPosixPath(p), opts);
};

function patchedRealpathSync(p, opts) {
  if (typeof p === 'string' && WIN_DRIVE_RE.test(p)) {
    appendLog(fsLogFile, { op: 'realpathSync', path: p });
    const hit = lookupVirtualFile(p);
    if (hit !== null) return hit;
    throw enoent(p);
  }
  const flipped = typeof p === 'string' && FLIPPED_POSIX_RE.test(p);
  const res = realRealpathSync(unflipPosixPath(p), opts);
  return (flipped && typeof res === 'string') ? res.replace(/\//g, '\\') : res;
}
if (realRealpathNative) {
  patchedRealpathSync.native = function patchedRealpathNative(p, opts) {
    if (typeof p === 'string' && WIN_DRIVE_RE.test(p)) {
      appendLog(fsLogFile, { op: 'realpathSync.native', path: p });
      const hit = lookupVirtualFile(p);
      if (hit !== null) return hit;
      throw enoent(p);
    }
    const flipped = typeof p === 'string' && FLIPPED_POSIX_RE.test(p);
    const res = realRealpathNative(unflipPosixPath(p), opts);
    return (flipped && typeof res === 'string') ? res.replace(/\//g, '\\') : res;
  };
}
fs.realpathSync = patchedRealpathSync;

// 3. Windows 命名管道映射到隔离 unix socket（用于 macOS 下模拟 win32 驱动通信）
const realConnect = net.connect.bind(net);
const realCreateConnection = net.createConnection.bind(net);
const realSocketConnect = net.Socket.prototype.connect;
function rewriteNetArgs(args) {
  if (typeof args[0] === 'string') {
    const m = mapPipePath(args[0]);
    if (m) return [m, ...args.slice(1)];
  } else if (args[0] && typeof args[0] === 'object' && typeof args[0].path === 'string') {
    const m = mapPipePath(args[0].path);
    if (m) return [{ ...args[0], path: m }, ...args.slice(1)];
  } else if (Array.isArray(args[0]) && args[0][0] && typeof args[0][0] === 'object' && typeof args[0][0].path === 'string') {
    const m = mapPipePath(args[0][0].path);
    if (m) {
      const next = [...args[0]];
      next[0] = { ...next[0], path: m };
      return [next, ...args.slice(1)];
    }
  }
  return args;
}
net.connect = function patchedConnect(...args) { return realConnect(...rewriteNetArgs(args)); };
net.createConnection = function patchedCreateConnection(...args) { return realCreateConnection(...rewriteNetArgs(args)); };
net.Socket.prototype.connect = function patchedSocketConnect(...args) {
  return realSocketConnect.apply(this, rewriteNetArgs(args));
};

// 4. 拦截 Windows 系统工具 powershell.exe / taskkill.exe / where.exe（非 Windows 工具完全透传真实 child_process）
const realExecFile = childProcess.execFile;
const realExecFileSync = childProcess.execFileSync;
const realSpawn = childProcess.spawn;
const realSpawnSync = childProcess.spawnSync;
const realExecFilePromisify = realExecFile[util.promisify.custom];

function isPowerShell(file) {
  return /powershell(?:\.exe)?$/i.test(String(file || ''));
}
function isTaskkill(file) {
  return /taskkill(?:\.exe)?$/i.test(String(file || ''));
}
function isWhere(file) {
  return /(?:^|[\\/])where(?:\.exe)?$/i.test(String(file || ''));
}

function simulateWindowsTool(file, args) {
  const argv = Array.isArray(args) ? args.map(String) : [];
  appendLog(cmdLogFile, { file: String(file), args: argv });
  if (isWhere(file)) {
    const fakeClaude = process.env.R483_FAKE_CLAUDE_BIN || '';
    if (fakeClaude && argv.some((a) => /^claude(?:\.(?:exe|cmd))?$/i.test(a))) {
      return { stdout: `${fakeClaude}\n`, stderr: '' };
    }
    const e = new Error('INFO: Could not find files for the given pattern(s).');
    e.code = 1;
    return { error: e };
  }
  if (isTaskkill(file)) {
    const idx = argv.findIndex((a) => /^\/pid$/i.test(a));
    if (idx >= 0 && argv[idx + 1]) {
      const pid = Number(argv[idx + 1]);
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch (err) { return { error: err }; }
      }
    }
    return { stdout: 'SUCCESS\r\n', stderr: '' };
  }
  if (isPowerShell(file)) {
    const sc = readScenario();
    const joined = argv.join(' ');
    if (/SessionId/i.test(joined)) {
      if (sc.sessionIdError) return { error: new Error(sc.sessionIdError) };
      return { stdout: sc.sessionIdOutput !== undefined ? String(sc.sessionIdOutput) : '1\r\n', stderr: '' };
    }
    if (/StartTime|CreationDate|ToUnixTimeMilliseconds/i.test(joined)) {
      return { stdout: sc.startTimeOutput !== undefined ? String(sc.startTimeOutput) : `${Date.now()}\r\n`, stderr: '' };
    }
    if (/ExecutablePath|MainModule|ProcessId/i.test(joined) && !/StartMenu|Uninstall|AppPaths/i.test(joined)) {
      return { stdout: sc.exeOutput !== undefined ? String(sc.exeOutput) : '', stderr: '' };
    }
    if (sc.appsError) return { error: new Error(sc.appsError) };
    const appsPayload = typeof sc.appsJson === 'string'
      ? sc.appsJson
      : JSON.stringify(Array.isArray(sc.apps) ? sc.apps : []);
    return { stdout: appsPayload, stderr: '' };
  }
  return null;
}

function splitCmdLine(str) {
  let s = String(str || '').trim();
  // cmd.exe /s /c 会把整条命令再用一对双引号包裹
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    const inner = s.slice(1, -1);
    if (inner.startsWith('"')) s = inner;
  }
  const tokens = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && /\s/.test(ch)) {
      if (cur.length > 0) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function rewriteCmdExe(file, args) {
  if (!/(?:^|[\\/])cmd(?:\.exe)?$/i.test(String(file || ''))) return null;
  const argv = Array.isArray(args) ? args.map(String) : [];
  const fakeClaude = process.env.R483_FAKE_CLAUDE_BIN || '';
  if (!fakeClaude) return null;
  const cIdx = argv.findIndex((a) => /^\/c$/i.test(a));
  if (cIdx < 0) return null;
  const rest = argv.slice(cIdx + 1);
  if (rest.length === 0) return null;
  const tokens = rest.length === 1 ? splitCmdLine(rest[0]) : rest;
  if (tokens.length > 0 && /claude/i.test(tokens[0])) {
    return { file: fakeClaude, args: tokens.slice(1) };
  }
  return null;
}

function unflipOpts(opts) {
  if (!opts || typeof opts !== 'object') return opts;
  if (typeof opts.cwd === 'string' && FLIPPED_POSIX_RE.test(opts.cwd)) {
    return { ...opts, cwd: unflipPosixPath(opts.cwd) };
  }
  return opts;
}

function patchedExecFile(file, args, options, callback) {
  let argv = args;
  let opts = options;
  let cb = callback;
  if (typeof argv === 'function') { cb = argv; argv = []; opts = {}; }
  else if (typeof opts === 'function') { cb = opts; opts = {}; }
  else if (!Array.isArray(argv) && argv && typeof argv === 'object') { cb = opts; opts = argv; argv = []; }

  if (isPowerShell(file) || isTaskkill(file) || isWhere(file)) {
    const sim = simulateWindowsTool(file, argv);
    queueMicrotask(() => {
      if (typeof cb === 'function') {
        if (sim.error) cb(sim.error, '', sim.error.message);
        else cb(null, sim.stdout, sim.stderr);
      }
    });
    return { pid: 0, kill() {} };
  }
  appendLog(cmdLogFile, { kind: 'execFile', file: String(file), args: argv });
  const rw = rewriteCmdExe(file, argv);
  const cleanOpts = unflipOpts(opts);
  if (rw) return realExecFile.call(childProcess, rw.file, rw.args, cleanOpts, cb);
  return realExecFile.call(childProcess, file, argv, cleanOpts, cb);
}

patchedExecFile[util.promisify.custom] = function patchedExecFileAsync(file, args, options) {
  let argv = args;
  if (!Array.isArray(argv)) argv = [];
  if (isPowerShell(file) || isTaskkill(file) || isWhere(file)) {
    const sim = simulateWindowsTool(file, argv);
    if (sim.error) return Promise.reject(sim.error);
    return Promise.resolve({ stdout: sim.stdout, stderr: sim.stderr });
  }
  appendLog(cmdLogFile, { kind: 'execFileAsync', file: String(file), args: argv });
  const rw = rewriteCmdExe(file, argv);
  const f = rw ? rw.file : file;
  const a = rw ? rw.args : args;
  const cleanOpts = unflipOpts(options);
  if (typeof realExecFilePromisify === 'function') {
    return realExecFilePromisify.call(childProcess, f, a, cleanOpts);
  }
  return new Promise((resolve, reject) => {
    realExecFile.call(childProcess, f, a, cleanOpts, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout, stderr });
    });
  });
};

function patchedExecFileSync(file, args, options) {
  const argv = Array.isArray(args) ? args : [];
  if (isPowerShell(file) || isTaskkill(file) || isWhere(file)) {
    const sim = simulateWindowsTool(file, argv);
    if (sim.error) throw sim.error;
    return sim.stdout;
  }
  appendLog(cmdLogFile, { kind: 'execFileSync', file: String(file), args: argv });
  const rw = rewriteCmdExe(file, argv);
  const cleanOpts = unflipOpts(options);
  if (rw) return realExecFileSync.call(childProcess, rw.file, rw.args, cleanOpts);
  return realExecFileSync.call(childProcess, file, args, cleanOpts);
}

childProcess.execFile = patchedExecFile;
childProcess.execFileSync = patchedExecFileSync;
childProcess.spawn = function patchedSpawn(file, args, options) {
  appendLog(cmdLogFile, { kind: 'spawn', file: String(file), args: Array.isArray(args) ? args.map(String) : [] });
  const rw = rewriteCmdExe(file, args);
  const cleanOpts = unflipOpts(options);
  if (rw) return realSpawn.call(childProcess, rw.file, rw.args, cleanOpts);
  return realSpawn.call(childProcess, file, args, cleanOpts);
};
childProcess.spawnSync = function patchedSpawnSync(file, args, options) {
  appendLog(cmdLogFile, { kind: 'spawnSync', file: String(file), args: Array.isArray(args) ? args.map(String) : [] });
  const rw = rewriteCmdExe(file, args);
  const cleanOpts = unflipOpts(options);
  if (rw) return realSpawnSync.call(childProcess, rw.file, rw.args, cleanOpts);
  return realSpawnSync.call(childProcess, file, args, cleanOpts);
};

const realPromisesStat = fsp.stat.bind(fsp);
const realPromisesLstat = fsp.lstat.bind(fsp);
const realPromisesRealpath = fsp.realpath.bind(fsp);
fsp.stat = async function patchedPromisesStat(p, opts) {
  if (typeof p === 'string' && WIN_DRIVE_RE.test(p)) {
    appendLog(fsLogFile, { op: 'fsp.stat', path: p });
    if (lookupVirtualFile(p) !== null) return makeFakeStat();
    throw enoent(p);
  }
  return realPromisesStat(unflipPosixPath(p), opts);
};
fsp.lstat = async function patchedPromisesLstat(p, opts) {
  if (typeof p === 'string' && WIN_DRIVE_RE.test(p)) {
    appendLog(fsLogFile, { op: 'fsp.lstat', path: p });
    if (lookupVirtualFile(p) !== null) return makeFakeStat();
    throw enoent(p);
  }
  return realPromisesLstat(unflipPosixPath(p), opts);
};
fsp.realpath = async function patchedPromisesRealpath(p, opts) {
  if (typeof p === 'string' && WIN_DRIVE_RE.test(p)) {
    appendLog(fsLogFile, { op: 'fsp.realpath', path: p });
    const hit = lookupVirtualFile(p);
    if (hit !== null) return hit;
    throw enoent(p);
  }
  const flipped = typeof p === 'string' && FLIPPED_POSIX_RE.test(p);
  const res = await realPromisesRealpath(unflipPosixPath(p), opts);
  return (flipped && typeof res === 'string') ? res.replace(/\//g, '\\') : res;
};

const realPromisesAccess = fsp.access.bind(fsp);
const realPromisesMkdir = fsp.mkdir.bind(fsp);
const realPromisesReadFile = fsp.readFile.bind(fsp);
const realPromisesWriteFile = fsp.writeFile.bind(fsp);
fsp.access = async function patchedAccess(p, mode) {
  return realPromisesAccess(unflipPosixPath(p), mode);
};
fsp.mkdir = async function patchedMkdir(p, opts) {
  return realPromisesMkdir(unflipPosixPath(p), opts);
};
fsp.readFile = async function patchedReadFile(p, opts) {
  return realPromisesReadFile(unflipPosixPath(p), opts);
};
fsp.writeFile = async function patchedWriteFile(p, data, opts) {
  return realPromisesWriteFile(unflipPosixPath(p), data, opts);
};
const realStat = fs.stat.bind(fs);
const realRealpath = fs.realpath.bind(fs);
const realRealpathCbNative = fs.realpath.native ? fs.realpath.native.bind(fs.realpath) : null;
fs.stat = function patchedStat(p, ...rest) {
  return realStat(unflipPosixPath(p), ...rest);
};
function wrapCbRealpath(fn) {
  return function wrappedRealpath(p, ...rest) {
    const flipped = typeof p === 'string' && FLIPPED_POSIX_RE.test(p);
    const cb = rest[rest.length - 1];
    if (flipped && typeof cb === 'function') {
      const nextRest = [...rest.slice(0, -1), (err, resolved) => {
        if (!err && typeof resolved === 'string') cb(null, resolved.replace(/\//g, '\\'));
        else cb(err, resolved);
      }];
      return fn(unflipPosixPath(p), ...nextRest);
    }
    return fn(unflipPosixPath(p), ...rest);
  };
}
fs.realpath = wrapCbRealpath(realRealpath);
if (realRealpathCbNative) {
  fs.realpath.native = wrapCbRealpath(realRealpathCbNative);
}

const realExec = childProcess.exec;
const realExecSync = childProcess.execSync;
childProcess.exec = function patchedExec(cmd, options, callback) {
  appendLog(cmdLogFile, { kind: 'exec', cmd: String(cmd) });
  return realExec.call(childProcess, cmd, options, callback);
};
childProcess.execSync = function patchedExecSync(cmd, options) {
  appendLog(cmdLogFile, { kind: 'execSync', cmd: String(cmd) });
  return realExecSync.call(childProcess, cmd, options);
};

syncBuiltinESMExports();
