// r322-crashlog-epipe-guard 黑盒验收测试：
// R1-R3 为复现用例（修前必红，修后全绿）；G1-G2 为相邻回归用例（修前修后均绿）。
// 仅通过真实子进程（node server/index.js）、HTTP 接口与公开导出函数 writeCrashLog 校验。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeCrashLog } from '../../../server/routes/client-log.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..', '..', '..');
const PRELOAD = path.join(REPO, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs');
const ENTRY = path.join(REPO, 'server', 'index.js');

const FORBIDDEN = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const PORT_MIN = 6711;
const PORT_MAX = 6739;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred, timeoutMs, stepMs = 40) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (pred()) return true;
    if (Date.now() >= end) return false;
    await sleep(stepMs);
  }
}

async function pickFreePort() {
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (FORBIDDEN.has(p)) continue;
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(p, '127.0.0.1', () => {
        s.close(() => resolve(true));
      });
    });
    if (ok) return p;
  }
  throw new Error(`端口段 ${PORT_MIN}-${PORT_MAX} 无可用端口`);
}

function makeTempHome(prefix = 'r322-home-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTempDir(dir) {
  // Windows 上子进程退出后文件句柄释放存在短暂延迟，带重试避免 EBUSY / EPERM
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function startBackend({ home, port }) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('ANTHROPIC_') || k.startsWith('CLAUDE_CODE_')) delete env[k];
  }
  for (const k of ['CLAUDE_CONFIG_DIR', 'CGUI_ENABLE_LOCAL_ROUTES', 'CGUI_WATCHDOG', 'CGUI_TAURI', 'CGUI_OPEN_BROWSER']) {
    delete env[k];
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    CU_TEST_HOME: home,
    PORT: String(port),
    HOST: '127.0.0.1',
    CGUI_DISABLE_FILE_WATCHER: '1',
    CGUI_OPEN_BROWSER: '0',
  });
  const child = spawn(process.execPath, ['--import', pathToFileURL(PRELOAD).href, ENTRY], {
    cwd: home,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const proc = { child, home, port, stdout: '', stderr: '', done: false, exit: null };
  child.stdout.on('data', (d) => { proc.stdout += d; });
  child.stderr.on('data', (d) => { proc.stderr += d; });
  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});
  proc.exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      proc.done = true;
      proc.exit = { code, signal };
      resolve(proc.exit);
    });
    child.once('error', (error) => {
      proc.done = true;
      proc.exit = { code: null, signal: null, error };
      resolve(proc.exit);
    });
  });
  proc.waitReady = async (ms = 15000) => {
    const ok = await waitFor(() => proc.stdout.includes('server READY') || proc.done, ms);
    return ok && proc.stdout.includes('server READY');
  };
  proc.waitExit = async (ms) => {
    await waitFor(() => proc.done, ms);
    return proc.done;
  };
  return proc;
}

async function forceKill(proc) {
  if (!proc || proc.done) return;
  try { proc.child.kill('SIGKILL'); } catch { /* 已退出 */ }
  await waitFor(() => proc.done, 3000);
}

async function stopGraceful(proc) {
  if (!proc || proc.done) return;
  try { proc.child.kill('SIGTERM'); } catch { /* 已退出 */ }
  if (await waitFor(() => proc.done, 4000)) return;
  await forceKill(proc);
}

async function safeFetch(url, init = {}) {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(2000) });
    await r.text().catch(() => '');
    return r.status;
  } catch (e) {
    return `fetch-error:${e?.cause?.code || e?.name || 'unknown'}`;
  }
}

function readCrashLogStats(home) {
  const file = path.join(home, '.claude-gui', 'crash.log');
  if (!fs.existsSync(file)) return { exists: false, size: 0, lines: 0, rows: [] };
  const size = fs.statSync(file).size;
  // 限制读取上限，防止修前复现文件暴涨时拖慢测试进程内存
  const fd = fs.openSync(file, 'r');
  try {
    const cap = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(cap);
    fs.readSync(fd, buf, 0, cap, 0);
    const text = buf.toString('utf8');
    const rawLines = text.split('\n').filter((l) => l.trim());
    const rows = [];
    for (const l of rawLines) {
      try { rows.push(JSON.parse(l)); } catch { /* 截断尾行或非 JSON 忽略 */ }
    }
    return { exists: true, size, lines: rawLines.length, rows };
  } finally {
    fs.closeSync(fd);
  }
}

// R1（修前必红）：piped stderr 断流后触发 console.error，不得陷入 EPIPE 死循环写爆 crash.log，且应干净退出
test('R1: piped stderr 断流后触发 stderr 日志不进入 EPIPE 死循环写爆 crash.log 且进程干净退出', { timeout: 25000 }, async () => {
  const home = makeTempHome('r322-r1-');
  // 预置 .claude-gui/skins 为普通文件，使 POST /api/skins/import-inline 的 mkdir(SKINS_DIR) 稳定抛 EEXIST -> console.error
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude-gui', 'skins'), 'not-a-dir');
  const port = await pickFreePort();
  const proc = startBackend({ home, port });
  try {
    const ready = await proc.waitReady(15000);
    assert.equal(ready, true, `后端未在端口 ${port} 就绪，stderr=${proc.stderr}`);
    const health = await safeFetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(health, 200, `启动后 /api/health 应为 200，实际=${health}`);

    // 切断父端 stderr 读取管道并等待底层 fd 彻底关闭，模拟父进程/测试宿主退出导致的真实内核 EPIPE
    await new Promise((resolve) => {
      if (proc.child.stderr.destroyed && proc.child.stderr.closed) return resolve();
      proc.child.stderr.once('close', resolve);
      proc.child.stderr.destroy();
      setTimeout(resolve, 300);
    });
    await sleep(50);

    // 触发两次确定会写 stderr 的黑盒 HTTP 请求（忽略连接因服务主动退出而断开）
    const payload = JSON.stringify({
      kind: 'skinjson',
      name: 'epipe-probe',
      skinJson: {
        format: 'cgui-skin/1',
        name: 'epipe-probe',
        tier: 1,
        shared: { vars: { '--color-canvas': '#ffffff' } },
      },
    });
    await safeFetch(`http://127.0.0.1:${port}/api/skins/import-inline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
    if (!proc.done) {
      await safeFetch(`http://127.0.0.1:${port}/api/skins/import-inline`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      });
    }

    // 观察最多 1500ms：修后应在短时间内因断管主动退出且不刷盘；修前会死循环狂写数十 MB 且不退出
    const exitedOnItsOwn = await proc.waitExit(1500);
    // 先立即强杀（避免修前失败时继续写盘），再采集结果并断言
    if (!exitedOnItsOwn) {
      await forceKill(proc);
    }

    const stats = readCrashLogStats(home);
    assert.equal(
      exitedOnItsOwn,
      true,
      `stderr 管道断流后进程应在 1500ms 内自主退出避免孤儿滞留，实际超时未退（crash.log size=${stats.size} bytes）`,
    );
    assert.ok(
      proc.exit && proc.exit.code !== 0 && proc.exit.code !== null,
      `stderr 断流退出码应为非 0 整数，实际=${JSON.stringify(proc.exit)}`,
    );
    assert.ok(
      stats.size <= 16 * 1024,
      `crash.log 体积不得因 EPIPE 死循环膨胀（上限 16384 字节），实际=${stats.size} 字节`,
    );
    assert.ok(
      stats.lines <= 10,
      `crash.log 行数应极少（上限 10 行），实际读到 >= ${stats.lines} 行`,
    );
  } finally {
    await forceKill(proc);
    removeTempDir(home);
  }
});

// R2（修前必红）：短时间高频突发调用 writeCrashLog 须受滑窗限流约束
test('R2: 高频突发调用 writeCrashLog 受滑窗限流，不得 200 条全部无节制落盘', { timeout: 10000 }, () => {
  const dir = makeTempHome('r322-r2-');
  try {
    let okCount = 0;
    for (let i = 0; i < 200; i += 1) {
      const ok = writeCrashLog('uncaughtException', new Error(`storm-${i}`), dir);
      if (ok) okCount += 1;
    }
    const file = path.join(dir, 'crash.log');
    assert.ok(fs.existsSync(file), 'crash.log 应至少落盘首条记录');
    const rawLines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    assert.ok(okCount < 50, `200 次突发写入应受限流拦截（成功次数 < 50），实际 okCount=${okCount}`);
    assert.ok(
      rawLines.length >= 1 && rawLines.length <= 30,
      `实际落盘行数应被限流在 1..30 条之间，实际=${rawLines.length}`,
    );
    const parsed = rawLines.map((l) => JSON.parse(l));
    assert.equal(parsed[0].type, 'uncaughtException', '首条记录 type 须保持 uncaughtException');
    assert.ok(parsed[0].stack.includes('storm-0'), '首条记录 stack 须保留首个错误内容');
  } finally {
    removeTempDir(dir);
  }
});

// R3（修前必红）：目标 crash.log 已超运行期硬上限（20 MiB）时拒绝继续追加
test('R3: crash.log 已超过 20 MiB 运行期硬上限时 writeCrashLog 必须拒绝继续追加', { timeout: 15000 }, () => {
  const dir = makeTempHome('r322-r3-');
  try {
    const file = path.join(dir, 'crash.log');
    const overCapBytes = 20 * 1024 * 1024 + 1024;
    fs.writeFileSync(file, Buffer.alloc(overCapBytes, 0x61));
    const beforeSize = fs.statSync(file).size;
    assert.equal(beforeSize, overCapBytes);

    const written = writeCrashLog('uncaughtException', new Error('after-hard-cap'), dir);
    const afterSize = fs.statSync(file).size;
    assert.equal(written, false, '超过 20 MiB 硬上限后 writeCrashLog 必须返回 false');
    assert.equal(afterSize, beforeSize, `超过硬上限后 crash.log 体积不得增长（前=${beforeSize} 后=${afterSize}）`);
  } finally {
    removeTempDir(dir);
  }
});

// G1（相邻回归，修前修后均绿）：正常 stderr 可写时触发常规错误日志不影响存活，SIGTERM 优雅退出码 0
test('G1 回归: 正常 stderr 可写时常规错误日志不影响服务存活，SIGTERM 退出码 0', { timeout: 25000 }, async () => {
  const home = makeTempHome('r322-g1-');
  fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude-gui', 'skins'), 'not-a-dir');
  const port = await pickFreePort();
  const proc = startBackend({ home, port });
  try {
    const ready = await proc.waitReady(15000);
    assert.equal(ready, true, `后端未就绪，stderr=${proc.stderr}`);

    // 触发一次常规 console.error，stderr 正常时服务必须继续存活
    const st = await safeFetch(`http://127.0.0.1:${port}/api/skins/import-inline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'skinjson',
        name: 'healthy-stderr-probe',
        skinJson: {
          format: 'cgui-skin/1',
          name: 'healthy-stderr-probe',
          tier: 1,
          shared: { vars: { '--color-canvas': '#ffffff' } },
        },
      }),
    });
    assert.equal(st, 500, `损坏 skins 路径触发内部错误应返回 500，实际=${st}`);
    await sleep(150);
    assert.equal(proc.done, false, 'stderr 正常可写时普通错误日志不得导致后端退出');
    assert.ok(proc.stderr.includes('[skins] import-inline failed:'), `stderr 应收到常规错误日志，实际=${proc.stderr}`);

    const health = await safeFetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(health, 200, `/api/health 应仍为 200，实际=${health}`);

    await stopGraceful(proc);
    if (process.platform === 'win32') {
      // Windows 不支持 POSIX SIGTERM 优雅信号投递，child.kill('SIGTERM') 会强杀并返回 null/非 0 退出码
      assert.equal(proc.done, true, `Windows 下 stopGraceful 后进程应已退出，实际=${JSON.stringify(proc.exit)}`);
    } else {
      assert.equal(proc.exit?.code, 0, `SIGTERM 应以退出码 0 退出，实际=${JSON.stringify(proc.exit)}`);
    }
  } finally {
    await forceKill(proc);
    removeTempDir(home);
  }
});

// G2（相邻回归，修前修后均绿）：EADDRINUSE 端口冲突契约 + 低频小文件 writeCrashLog 正常落盘
test('G2 回归: 端口冲突 EADDRINUSE 退出码 1 并写 crash.log/stderr，且低频 writeCrashLog 正常落盘', { timeout: 25000 }, async () => {
  const home = makeTempHome('r322-g2-');
  const dir = makeTempHome('r322-g2-log-');
  const port = await pickFreePort();
  const blocker = net.createServer((sock) => sock.destroy());
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(port, '127.0.0.1', resolve);
  });
  let proc = null;
  try {
    proc = startBackend({ home, port });
    const exited = await proc.waitExit(15000);
    assert.equal(exited, true, '端口冲突时后端应在 15s 内退出');
    assert.equal(proc.exit?.code, 1, `EADDRINUSE 退出码应为 1，实际=${JSON.stringify(proc.exit)}`);
    assert.ok(
      proc.stderr.includes('already in use') || proc.stderr.includes('EADDRINUSE'),
      `stderr 应输出端口冲突提示，实际=${proc.stderr}`,
    );
    const stats = readCrashLogStats(home);
    assert.ok(stats.exists, 'EADDRINUSE 后应生成 crash.log');
    assert.ok(
      stats.rows.some((r) => typeof r.stack === 'string' && r.stack.includes('EADDRINUSE')),
      `crash.log 应含 EADDRINUSE 记录，实际=${JSON.stringify(stats.rows)}`,
    );

    // 常规低频 writeCrashLog 形态回归
    const longErr = new Error('normal-err-' + 'x'.repeat(4000));
    assert.equal(writeCrashLog('uncaughtException', longErr, dir), true, '首条写入应成功');
    assert.equal(writeCrashLog('unhandledRejection', 'plain-reason', dir), true, '第二条写入应成功');
    const lines = fs.readFileSync(path.join(dir, 'crash.log'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 2, '低频两条记录均应落盘');
    const r0 = JSON.parse(lines[0]);
    const r1 = JSON.parse(lines[1]);
    assert.equal(r0.type, 'uncaughtException');
    assert.ok(r0.stack.includes('normal-err-') && r0.stack.length <= 2048);
    assert.equal(r1.type, 'unhandledRejection');
    assert.equal(r1.stack, 'plain-reason');
  } finally {
    await forceKill(proc);
    await new Promise((r) => blocker.close(() => r()));
    removeTempDir(home);
    removeTempDir(dir);
  }
});
