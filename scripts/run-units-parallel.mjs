#!/usr/bin/env node
// R356-02 / B5: 独立沙箱 LPT 并行单测执行池（每子进程独立隔离 HOME/TMPDIR、超时强杀防孤儿、诊断零吞错）。
// 用法: node scripts/run-units-parallel.mjs [--files f1,f2] [--grep regex] [--concurrency N] [--timeout sec] [--sandbox|--no-sandbox] [--timings-file path]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_OUTPUT_TAIL_BYTES = 64 * 1024;
const KILL_GRACE_MS = 500;

function resolveMainRepoRoot() {
  try {
    const commonDirRaw = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (commonDirRaw) {
      const commonDirAbs = path.resolve(ROOT, commonDirRaw);
      if (path.basename(commonDirAbs) === '.git') {
        return path.dirname(commonDirAbs);
      }
    }
  } catch {
    // 非 git 仓库环境回退当前工作树
  }
  return ROOT;
}

function findSandboxProfile(mainRoot) {
  const candidates = [
    path.join(ROOT, '.devflow', 'devflow-scripts', 'deny-protected-ports.sb'),
    path.join(mainRoot, '.devflow', 'devflow-scripts', 'deny-protected-ports.sb'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

function parseCliArgs(argv, mainRoot) {
  const defaultConcurrency = Math.min(10, Math.max(2, (os.cpus()?.length || 4) - 2));
  const opts = {
    files: [],
    grep: null,
    concurrency: defaultConcurrency,
    timeoutSec: 300,
    sandboxMode: 'auto', // 'auto' | 'on' | 'off'
    timingsFile: path.join(mainRoot, '.devflow', 'unit-timings.json'),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--files' && i + 1 < argv.length) {
      const items = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
      opts.files.push(...items);
    } else if (arg.startsWith('--files=')) {
      const items = arg.slice('--files='.length).split(',').map((s) => s.trim()).filter(Boolean);
      opts.files.push(...items);
    } else if (arg === '--grep' && i + 1 < argv.length) {
      opts.grep = argv[++i];
    } else if (arg.startsWith('--grep=')) {
      opts.grep = arg.slice('--grep='.length);
    } else if (arg === '--concurrency' && i + 1 < argv.length) {
      opts.concurrency = Number(argv[++i]);
    } else if (arg.startsWith('--concurrency=')) {
      opts.concurrency = Number(arg.slice('--concurrency='.length));
    } else if (arg === '--timeout' && i + 1 < argv.length) {
      opts.timeoutSec = Number(argv[++i]);
    } else if (arg.startsWith('--timeout=')) {
      opts.timeoutSec = Number(arg.slice('--timeout='.length));
    } else if (arg === '--sandbox') {
      opts.sandboxMode = 'on';
    } else if (arg === '--no-sandbox') {
      opts.sandboxMode = 'off';
    } else if (arg === '--timings-file' && i + 1 < argv.length) {
      const raw = argv[++i];
      if (!raw || !raw.trim()) throw new Error('--timings-file 须提供非空路径');
      opts.timingsFile = path.resolve(raw);
    } else if (arg.startsWith('--timings-file=')) {
      const raw = arg.slice('--timings-file='.length);
      if (!raw || !raw.trim()) throw new Error('--timings-file 须提供非空路径');
      opts.timingsFile = path.resolve(raw);
    } else if (!arg.startsWith('-')) {
      opts.files.push(arg);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) {
    throw new Error(`--concurrency 须为正整数，收到: ${opts.concurrency}`);
  }
  if (!Number.isFinite(opts.timeoutSec) || opts.timeoutSec <= 0) {
    throw new Error(`--timeout 须为正数（秒），收到: ${opts.timeoutSec}`);
  }
  if (opts.grep !== null) {
    try {
      opts.grepRegex = new RegExp(opts.grep);
    } catch (err) {
      throw new Error(`--grep 正则语法非法 (${opts.grep}): ${err.message}`);
    }
  } else {
    opts.grepRegex = null;
  }

  return opts;
}

function resolveFileArg(rawFile) {
  if (path.isAbsolute(rawFile)) return path.resolve(rawFile);
  // 优先按调用者 cwd 解析，不存在时回退工作树 ROOT
  const fromCwd = path.resolve(process.cwd(), rawFile);
  if (fs.existsSync(fromCwd)) return fromCwd;
  return path.resolve(ROOT, rawFile);
}

function discoverUnitFiles(opts) {
  let rawList;
  if (opts.files.length > 0) {
    rawList = opts.files.map(resolveFileArg);
  } else {
    rawList = [];
    for (const dirRel of ['tests/unit', 'scripts']) {
      const dirAbs = path.join(ROOT, dirRel);
      if (!fs.existsSync(dirAbs)) continue;
      for (const ent of fs.readdirSync(dirAbs, { withFileTypes: true })) {
        if (ent.isFile() && /^check-.*\.mjs$/.test(ent.name)) {
          rawList.push(path.join(dirAbs, ent.name));
        }
      }
    }
    rawList.sort();
  }

  const deduped = [...new Set(rawList)];
  if (!opts.grepRegex) return deduped;

  return deduped.filter((fp) => {
    if (!fs.existsSync(fp)) return true; // 缺失文件保留给执行阶段报错，绝不静默跳过
    try {
      return opts.grepRegex.test(fs.readFileSync(fp, 'utf8'));
    } catch {
      return true;
    }
  });
}

function timingKeyOf(filePath) {
  const rel = path.relative(ROOT, filePath);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join('/');
  }
  return filePath;
}

function loadTimings(timingsFile) {
  try {
    const raw = fs.readFileSync(timingsFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // 首次无历史记录或文件损坏时忽略并重建
  }
  return {};
}

function saveTimingsAtomic(timingsFile, deltaTimings) {
  let tmp = null;
  try {
    const dir = path.dirname(timingsFile);
    fs.mkdirSync(dir, { recursive: true });
    // 写前重读最新磁盘 timings 合并，减少多实例并发写丢失历史记录
    const merged = { ...loadTimings(timingsFile), ...deltaTimings };
    tmp = `${timingsFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, timingsFile);
    tmp = null;
  } catch (err) {
    if (tmp) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
    console.error(`[run-units-parallel] 写回 timings 文件失败 (${timingsFile}): ${err.message}`);
  }
}

function sortFilesLpt(files, timings) {
  const items = files.map((filePath) => {
    const key = timingKeyOf(filePath);
    const prevMs = Number(timings[key]);
    const hasTiming = Number.isFinite(prevMs) && prevMs > 0;
    let size = 0;
    try { size = fs.statSync(filePath).size; } catch { size = 0; }
    return { filePath, key, hasTiming, prevMs: hasTiming ? prevMs : 0, size };
  });

  // LPT 调度：有历史耗时的按耗时降序优先发射，无历史的按文件体积降序排列，降低长尾空等
  items.sort((a, b) => {
    if (a.hasTiming !== b.hasTiming) return a.hasTiming ? -1 : 1;
    if (a.hasTiming && b.hasTiming && b.prevMs !== a.prevMs) return b.prevMs - a.prevMs;
    if (b.size !== a.size) return b.size - a.size;
    return a.key.localeCompare(b.key);
  });

  return items;
}

function appendTail(current, chunk) {
  const next = current + chunk;
  const buf = Buffer.from(next, 'utf8');
  if (buf.length <= MAX_OUTPUT_TAIL_BYTES) return next;
  return buf.subarray(buf.length - MAX_OUTPUT_TAIL_BYTES).toString('utf8');
}

function windowsTaskkillPath() {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.join(sysRoot, 'System32', 'taskkill.exe');
}

function killWindowsTreeAsync(child) {
  if (!child || child.pid == null) return;
  const fallbackKill = () => {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  };
  try {
    // Windows 先 taskkill /PID /T /F 整树终止，再在退出或超时后兜底 child.kill，防止先杀父进程致孙进程孤儿
    const tk = spawn(windowsTaskkillPath(), ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const timer = setTimeout(fallbackKill, KILL_GRACE_MS);
    timer.unref?.();
    tk.on('close', () => {
      clearTimeout(timer);
      fallbackKill();
    });
    tk.on('error', () => {
      clearTimeout(timer);
      fallbackKill();
    });
    tk.unref?.();
  } catch {
    fallbackKill();
  }
}

function terminateChildTree(child, signal) {
  if (!child || child.pid == null) return;
  if (process.platform === 'win32') {
    killWindowsTreeAsync(child);
    return;
  }
  try { process.kill(-child.pid, signal); } catch { /* ignore */ }
  try { child.kill(signal); } catch { /* ignore */ }
}

const ISOLATED_ENV_KEYS_UPPER = new Set([
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TMPDIR',
  'TEMP',
  'TMP',
  'HOMEDRIVE',
  'HOMEPATH',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
]);

function buildIsolatedEnv(isoHome, isoTmp) {
  const appData = path.join(isoHome, 'AppData', 'Roaming');
  const localAppData = path.join(isoHome, 'AppData', 'Local');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });

  // Windows 环境变量大小写不敏感：先剔除原 env 中任意大小写变体的隔离键，防止混合大小写重复键泄漏宿主机路径
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (ISOLATED_ENV_KEYS_UPPER.has(key.toUpperCase())) {
      delete env[key];
    }
  }

  Object.assign(env, {
    HOME: isoHome,
    USERPROFILE: isoHome,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    TMPDIR: isoTmp,
    TEMP: isoTmp,
    TMP: isoTmp,
    XDG_CONFIG_HOME: path.join(isoHome, '.config'),
    XDG_CACHE_HOME: path.join(isoHome, '.cache'),
    XDG_DATA_HOME: path.join(isoHome, '.local', 'share'),
  });

  if (process.platform === 'win32') {
    const parsed = path.parse(isoHome);
    const driveMatch = /^([A-Za-z]:)/.exec(parsed.root);
    if (driveMatch) {
      env.HOMEDRIVE = driveMatch[1];
      env.HOMEPATH = isoHome.slice(driveMatch[1].length) || '\\';
    }
  }
  return env;
}

const activeChildren = new Set();
const activeIsoRoots = new Set();

function cleanupIsoRootSync(isoRoot) {
  activeIsoRoots.delete(isoRoot);
  try {
    fs.rmSync(isoRoot, { recursive: true, force: true });
  } catch {
    // 清理失败不覆盖真实测试结论
  }
}

function runSingleUnit(item, { timeoutMs, sandboxProfile }) {
  return new Promise((resolve) => {
    const startMs = Date.now();
    if (!fs.existsSync(item.filePath)) {
      resolve({
        ...item,
        ok: false,
        code: 1,
        signal: null,
        timedOut: false,
        durationMs: Date.now() - startMs,
        stdout: '',
        stderr: `测试文件不存在: ${item.filePath}`,
      });
      return;
    }

    // 每个单测分配严格独立的临时 HOME / USERPROFILE / APPDATA / TMPDIR，杜绝相互干扰或污染宿主机 HOME
    const isoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-unit-iso-'));
    activeIsoRoots.add(isoRoot);
    const isoHome = path.join(isoRoot, 'home');
    const isoTmp = path.join(isoRoot, 'tmp');
    fs.mkdirSync(isoHome, { recursive: true });
    fs.mkdirSync(isoTmp, { recursive: true });

    const env = buildIsolatedEnv(isoHome, isoTmp);

    const cmd = sandboxProfile ? '/usr/bin/sandbox-exec' : process.execPath;
    const args = sandboxProfile
      ? ['-f', sandboxProfile, process.execPath, item.filePath]
      : [item.filePath];

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer = null;
    let hardSettleTimer = null;

    const child = spawn(cmd, args, {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    activeChildren.add(child);

    const finalize = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      clearTimeout(hardSettleTimer);
      activeChildren.delete(child);
      cleanupIsoRootSync(isoRoot);
      const durationMs = Date.now() - startMs;
      const ok = !timedOut && code === 0 && !signal;
      resolve({
        ...item,
        ok,
        code,
        signal,
        timedOut,
        durationMs,
        stdout,
        stderr,
      });
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout = appendTail(stdout, chunk); });
    child.stderr?.on('data', (chunk) => { stderr = appendTail(stderr, chunk); });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') {
        killWindowsTreeAsync(child);
        hardSettleTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finalize(124, 'SIGKILL');
        }, KILL_GRACE_MS * 2);
        hardSettleTimer.unref?.();
        return;
      }
      terminateChildTree(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        terminateChildTree(child, 'SIGKILL');
        hardSettleTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finalize(124, 'SIGKILL');
        }, 500);
        hardSettleTimer.unref?.();
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.on('error', (err) => {
      stderr = appendTail(stderr, `\n[spawn error] ${err.message}\n`);
      finalize(1, null);
    });
    child.on('close', (code, signal) => {
      finalize(code, signal);
    });
  });
}

async function main() {
  const mainRoot = resolveMainRepoRoot();
  const opts = parseCliArgs(process.argv.slice(2), mainRoot);
  const files = discoverUnitFiles(opts);

  let sandboxProfile = null;
  if (opts.sandboxMode !== 'off' && process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
    sandboxProfile = findSandboxProfile(mainRoot);
  }
  if (opts.sandboxMode === 'on' && !sandboxProfile) {
    console.error('[run-units-parallel] 已指定 --sandbox，但未找到 /usr/bin/sandbox-exec 或 deny-protected-ports.sb');
    process.exit(2);
  }

  const timings = loadTimings(opts.timingsFile);
  const queue = sortFilesLpt(files, timings);
  const total = queue.length;
  const timeoutMs = Math.round(opts.timeoutSec * 1000);
  const startAll = Date.now();

  const onParentSignal = (sig) => {
    for (const ch of activeChildren) terminateChildTree(ch, 'SIGKILL');
    for (const isoRoot of [...activeIsoRoots]) cleanupIsoRootSync(isoRoot);
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', onParentSignal);
  process.on('SIGTERM', onParentSignal);

  const results = [];
  let cursor = 0;

  async function worker() {
    while (cursor < queue.length) {
      const idx = cursor;
      cursor += 1;
      const res = await runSingleUnit(queue[idx], { timeoutMs, sandboxProfile });
      results.push(res);
    }
  }

  const workerCount = Math.min(opts.concurrency, Math.max(1, total));
  if (total > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  process.off('SIGINT', onParentSignal);
  process.off('SIGTERM', onParentSignal);

  const deltaTimings = {};
  let pass = 0;
  let fail = 0;
  const failures = [];

  for (const r of results) {
    deltaTimings[r.key] = r.durationMs;
    if (r.ok) {
      pass += 1;
    } else {
      fail += 1;
      failures.push(r);
    }
  }

  saveTimingsAtomic(opts.timingsFile, deltaTimings);

  for (const f of failures) {
    const reason = f.timedOut
      ? `TIMEOUT (${opts.timeoutSec}s)`
      : (f.signal ? `signal=${f.signal}` : `exit=${f.code}`);
    console.error(`\nFAIL ${f.key} [${reason}, ${f.durationMs}ms]`);
    if (f.stdout.trim()) {
      console.error('--- stdout ---');
      console.error(f.stdout.trimEnd());
    }
    if (f.stderr.trim()) {
      console.error('--- stderr ---');
      console.error(f.stderr.trimEnd());
    }
  }

  const secs = ((Date.now() - startAll) / 1000).toFixed(2);
  console.log(`pass=${pass} fail=${fail} total=${total} secs=${secs}`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(`[run-units-parallel] ${err?.message || err}`);
  process.exit(2);
});
