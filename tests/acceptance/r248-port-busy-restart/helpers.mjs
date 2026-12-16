// r248 守护脚本(gui.command)黑盒验收的公共工具。
// 只通过对外入口交互:运行 gui.command、读它的标准输出、用 lsof / HTTP 看端口、用「另一个程序」占端口。
// 铁规:
//   · 端口只用 7841-7849(文件锁 + lsof 双重核对,多个用例文件并行时互不撞);
//   · HOME / USERPROFILE / CU_TEST_HOME 指向本套件 .artifacts 下的临时家目录,NODE_OPTIONS 带 no-outbound 与 cu-preload,
//     清掉 ANTHROPIC_* / CLAUDE_CODE_OAUTH_TOKEN / *_proxy;PATH 最前面放假 `open`(只写日志,绝不真开浏览器);
//   · 守护脚本以独立进程组启动,杀进程只按自己记录的进程组号与后端 pid。
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const suiteDir = here;
export const worktree = path.resolve(process.env.R248_WORKTREE || path.join(here, '..', '..', '..'));
export const artifacts = path.join(here, '.artifacts');
const NO_OUTBOUND_URL = pathToFileURL(path.join(worktree, 'tests', 'unit', 'q8-helpers', 'no-outbound.mjs')).href;
const CU_PRELOAD_URL = pathToFileURL(path.join(worktree, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const PORT_RANGE = [7841, 7842, 7843, 7844, 7845, 7846, 7847, 7848, 7849];

// ───────────────────────── 端口 ─────────────────────────
export function listenerPids(port) {
  const out = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  return String(out.stdout || '').split('\n').map((l) => Number(l.trim())).filter(Boolean);
}
/** 端口上除本测试进程自己(占位用)以外的监听者。 */
export const foreignListeners = (port) => listenerPids(port).filter((p) => p !== process.pid);

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** 在 7841-7849 里取一个空闲端口并加锁(锁是目录,里面记本进程 pid;死进程留下的锁会被回收)。 */
export async function allocPort() {
  const lockRoot = path.join(artifacts, 'portlocks');
  fs.mkdirSync(lockRoot, { recursive: true });
  const deadline = Date.now() + 15 * 60_000;
  for (;;) {
    for (const port of PORT_RANGE) {
      const lock = path.join(lockRoot, String(port));
      try {
        fs.mkdirSync(lock);
      } catch {
        let owner = 0;
        try { owner = Number(fs.readFileSync(path.join(lock, 'pid'), 'utf8')); } catch { /* 刚建还没写 */ }
        if (owner && !isAlive(owner)) {
          try { fs.unlinkSync(path.join(lock, 'pid')); fs.rmdirSync(lock); } catch { /* 被别人先回收 */ }
        }
        continue;
      }
      fs.writeFileSync(path.join(lock, 'pid'), String(process.pid));
      if (listenerPids(port).length) { releasePort(port); continue; }
      return port;
    }
    if (Date.now() > deadline) throw new Error('ENVIRONMENT_BLOCKED: 7841-7849 没有空闲端口');
    await sleep(1000);
  }
}
export function releasePort(port) {
  const lock = path.join(artifacts, 'portlocks', String(port));
  try { fs.unlinkSync(path.join(lock, 'pid')); } catch { /* 已无 */ }
  try { fs.rmdirSync(lock); } catch { /* 已无 */ }
}

// ───────────────────────── 「另一个程序」占端口 ─────────────────────────
/** 在 127.0.0.1:port 上监听(本测试进程充当「另一个程序」)。 */
export function occupy(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((sock) => sock.destroy());
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve({
        server,
        close: () => new Promise((r) => { server.close(() => r()); }),
      });
    });
  });
}
/** 反复尝试占住端口(原占用者刚退出时用),直到成功或超时。 */
export async function occupyWithRetry(port, ms = 8000) {
  const deadline = Date.now() + ms;
  let lastErr;
  while (Date.now() < deadline) {
    try { return await occupy(port); } catch (e) { lastErr = e; await sleep(10); }
  }
  throw new Error(`ENVIRONMENT_BLOCKED: ${ms}ms 内没能占住 127.0.0.1:${port}:${lastErr?.code || lastErr}`);
}

// ───────────────────────── 守护脚本实例 ─────────────────────────
const PROMPT_RE = /\[gui\] server exited \(code (\d+) after (\d+|\?)s\) — relaunching in (\d+)s…/;
/** 用来数「是否还在刷提示行」的宽松判据(不依赖新格式)。 */
export const LOOSE_PROMPT_RE = /server exited|relaunching/;

const liveGroups = new Set();
process.on('exit', () => { for (const pgid of liveGroups) { try { process.kill(-pgid, 'SIGKILL'); } catch { /* 已退 */ } } });

function cleanEnv(base) {
  const e = { ...base };
  for (const k of Object.keys(e)) {
    if (k.startsWith('ANTHROPIC_') || k.startsWith('CU_ALLOW_') || /_proxy$/i.test(k) || k === 'CLAUDE_CODE_OAUTH_TOKEN') delete e[k];
  }
  for (const k of ['HOST', 'CGUI_TAURI', 'TUNNEL_HOSTNAME', 'PORT']) delete e[k];
  return e;
}

/** 新建一个测试世界:端口 + 临时家目录 + 假 open。尚未启动守护脚本。 */
export async function newWorld(label) {
  const port = await allocPort();
  const dir = path.join(artifacts, `${label}-${crypto.randomBytes(3).toString('hex')}`);
  const home = path.join(dir, 'home');
  const fakeBin = path.join(dir, 'fakebin');
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude-gui', 'network.json'), JSON.stringify({ host: '127.0.0.1', port }));
  const openLog = path.join(dir, 'open.log');
  fs.writeFileSync(openLog, '');
  const fakeOpen = path.join(fakeBin, 'open');
  fs.writeFileSync(fakeOpen, `#!/bin/sh\necho "$@" >> "${openLog}"\nexit 0\n`);
  fs.chmodSync(fakeOpen, 0o755);
  const world = {
    label, port, dir, home, openLog, base: `http://127.0.0.1:${port}`,
    guard: null, occupier: null, backendPids: new Set(),
    openCalls: () => fs.readFileSync(openLog, 'utf8').split('\n').filter(Boolean),
    /** 启动守护脚本。entryDir 默认是本工作树根;后端入口坏掉的用例传临时拷贝目录。 */
    start(entryDir = worktree) {
      const env = cleanEnv({
        ...process.env,
        HOME: home, USERPROFILE: home, CU_TEST_HOME: home,
        PORT: String(port), CGUI_DISABLE_FILE_WATCHER: '1',
        PATH: `${fakeBin}:${process.env.PATH}`,
        NODE_OPTIONS: `--import=${NO_OUTBOUND_URL} --import=${CU_PRELOAD_URL}`,
      });
      env.HOST = '127.0.0.1';
      const logFile = path.join(dir, 'guard.log');
      const child = spawn(path.join(entryDir, 'gui.command'), [], { cwd: home, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      liveGroups.add(child.pid);
      const g = { child, pgid: child.pid, lines: [], t0: Date.now(), exited: null, exitAt: 0, logFile };
      let buf = '';
      const onData = (d) => {
        fs.appendFileSync(logFile, d);
        buf += d.toString('utf8');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { g.lines.push({ t: Date.now(), text: buf.slice(0, i).replace(/\r$/, '') }); buf = buf.slice(i + 1); }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('exit', (code, signal) => { g.exited = { code, signal }; g.exitAt = Date.now(); });
      world.guard = g;
      return g;
    },
    prompts() {
      const out = [];
      for (const l of world.guard.lines) {
        const m = PROMPT_RE.exec(l.text);
        if (m) out.push({ t: l.t, code: Number(m[1]), n: m[2] === '?' ? null : Number(m[2]), d: Number(m[3]), raw: l.text });
      }
      return out;
    },
    /** 松判据下「像提示行」的行数(新旧格式都算)。 */
    looseCount: () => world.guard.lines.filter((l) => LOOSE_PROMPT_RE.test(l.text)).length,
    tail(n = 25) { return world.guard.lines.slice(-n).map((l) => l.text).join('\n'); },
    /** 等到至少 count 条符合新格式的提示行;首条最多等 firstMs(旧代码没有这种行时尽快失败)。 */
    async waitPrompts(count, totalMs, firstMs = 45_000) {
      const t0 = Date.now();
      while (Date.now() - t0 < totalMs) {
        const have = world.prompts().length;
        if (have >= count) return world.prompts();
        if (have === 0 && Date.now() - t0 > firstMs) break;
        if (world.guard.exited) break;
        await sleep(100);
      }
      return world.prompts();
    },
    async waitHttp200(ms) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const r = spawnSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '2', `${world.base}/`], { encoding: 'utf8' });
        if (String(r.stdout).trim() === '200') return true;
        await sleep(250);
      }
      return false;
    },
    /** 守护脚本拉起的后端的监听 pid(排除本测试进程自己的占位监听);记录下来供收尾使用。 */
    backendPid() {
      const pids = foreignListeners(port);
      for (const p of pids) world.backendPids.add(p);
      return pids[0] || 0;
    },
    async waitBackendPid(ms, notPid = 0) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const p = world.backendPid();
        if (p && p !== notPid) return p;
        await sleep(100);
      }
      return 0;
    },
    /** 收尾:杀守护脚本进程组与自己记录过的后端 pid,核对端口释放;释放端口锁。 */
    async cleanup() {
      const g = world.guard;
      if (world.occupier) { try { await world.occupier.close(); } catch { /* 已关 */ } world.occupier = null; }
      if (g) {
        try { process.kill(-g.pgid, 'SIGTERM'); } catch { /* 已退 */ }
        for (let i = 0; i < 30 && !g.exited; i += 1) await sleep(100);
        try { process.kill(-g.pgid, 'SIGKILL'); } catch { /* 已退 */ }
        liveGroups.delete(g.pgid);
      }
      for (const p of world.backendPids) { if (isAlive(p)) { try { process.kill(p, 'SIGKILL'); } catch { /* 已退 */ } } }
      let released = false;
      for (let i = 0; i < 50; i += 1) { if (!listenerPids(port).length) { released = true; break; } await sleep(100); }
      releasePort(port);
      if (!released) throw new Error(`收尾后端口 ${port} 仍有监听者 ${listenerPids(port).join(',')}`);
    },
  };
  return world;
}

/** 在临时目录里造一份「后端入口文件无法加载」的仓库拷贝:守护脚本与 package.json 是拷贝,其余顶层项软链,server/index.js 一加载就抛错。 */
export function makeBrokenEntryCopy(world) {
  const copy = path.join(world.dir, 'broken-copy');
  fs.mkdirSync(path.join(copy, 'server'), { recursive: true });
  for (const f of ['gui.command', 'package.json', 'package-lock.json']) {
    fs.copyFileSync(path.join(worktree, f), path.join(copy, f));
  }
  fs.chmodSync(path.join(copy, 'gui.command'), 0o755);
  for (const name of fs.readdirSync(worktree)) {
    if (name.startsWith('.') || ['server', 'tests', 'gui.command', 'package.json', 'package-lock.json'].includes(name)) continue;
    fs.symlinkSync(path.join(worktree, name), path.join(copy, name));
  }
  fs.writeFileSync(path.join(copy, 'server', 'index.js'), "throw new Error('r248 test: backend entry cannot load');\n");
  return copy;
}

/** 单个用例的外壳:建世界 → 跑 → 无论成败都收尾;失败信息里附守护脚本最后输出。 */
export async function withWorld(label, fn) {
  const world = await newWorld(label);
  try {
    return await fn(world);
  } catch (e) {
    if (world.guard) e.message += `\n--- 守护脚本最后输出(日志 ${world.guard.logFile}) ---\n${world.tail()}`;
    throw e;
  } finally {
    await world.cleanup();
  }
}

export const DELAY_SEQ_8 = [1, 2, 4, 8, 16, 30, 30, 30];

/** 占住端口、起守护脚本、等到至少 count 条提示行(默认 6 条:此时等待已递增到 30 秒)。返回提示行。 */
export async function runOccupied(world, count = 6, totalMs = 200_000, entryDir) {
  world.occupier = await occupy(world.port);
  world.start(entryDir);
  return world.waitPrompts(count, totalMs);
}
