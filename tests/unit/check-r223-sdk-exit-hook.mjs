// check-r223-sdk-exit-hook:结束信号退出前摘掉开发包结束命令行进程的 exit 监听(r223 T13;接口 3.5 ①)。
// node tests/unit/check-r223-sdk-exit-hook.mjs
// 一、server/utils/shutdown.js 的 isSdkExitKillAllListener / detachSdkExitKillAll:一组假监听(开发包那种私有字段箭头函数、终端与
//     远程控制那种具名 killAll、computer-use 的 shutdown、别的匿名函数与几种近似写法)里只摘开发包那个,其余顺序不变、照常执行;
//     没找到 → 返回 0、记一行日志;取监听出错 → 不抛错。
// 二、子进程里真发 SIGTERM:仿开发包在真 process 上挂 exit 监听并起一个「命令行」孙进程。走 installShutdownSignals 退出 → 孙进程
//     收不到 SIGTERM、把手上的活干完,别的 exit 监听照跑,退出码 0;对照:别的退出路径(直接 process.exit(0))→ 孙进程收到 SIGTERM。
// 三、守卫:服务端实际导入的开发包文件里仍是这个监听的写法。开发包升级后这条红了,要重新确认退出时命令行进程的去向。
// 不起命令行、不连网;临时文件只写系统临时目录下自建的目录,结束时删掉。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SHUTDOWN_URL = new URL('../../server/utils/shutdown.js', import.meta.url);
const sd = await import(SHUTDOWN_URL.href);
const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 6).join('\n       ')}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function captureConsole(method, fn) {
  const real = console[method]; const lines = [];
  console[method] = (...a) => { lines.push(a.join(' ')); };
  try { return { value: await fn(), lines }; } finally { console[method] = real; }
}

// 仿开发包的追踪器:私有字段里的箭头函数挂到 exit 上,写法照抄 sdk.mjs 压缩后的样子;Spaced 是格式化过(带空白)的同一写法。
class SdkLikeTracker {
  #n=()=>this.killAll();
  constructor(log) { this.log = log; }
  get exitListener() { return this.#n; }
  track(proc) { proc.on('exit', this.#n); }
  killAll() { this.log.push('sdk killAll'); }
}
class SdkLikeTrackerSpaced {
  #n = () => this.killAll();
  constructor(log) { this.log = log; }
  get exitListener() { return this.#n; }
  track(proc) { proc.on('exit', this.#n); }
  killAll() { this.log.push('sdk(spaced) killAll'); }
}
// 终端、远程控制那种具名 killAll(process.once 挂)、computer-use 那种具名 shutdown。
const namedKillAll = (log, tag) => { function killAll() { log.push(tag); } return killAll; };
// 近似写法:都不该被认成开发包那个。
function nearMisses(log) {
  const host = {
    killAll(...a) { log.push(`near killAll(${a.length})`); },
    killAllHelpers() { log.push('near killAllHelpers'); },
    make() {
      return [
        () => this.killAll(1),
        () => this.killAllHelpers(),
        () => { this.killAll(); },
      ];
    },
  };
  return host.make();
}

console.log('[识别与摘除(假监听)]');
await check('只摘开发包那个箭头函数:其余监听顺序不变,emit exit 时照常执行、开发包的 killAll 不再执行', async () => {
  const log = [];
  const proc = new EventEmitter();
  const tracker = new SdkLikeTracker(log);
  proc.once('exit', namedKillAll(log, 'terminal killAll'));
  tracker.track(proc);
  proc.once('exit', namedKillAll(log, 'remote-control killAll'));
  proc.on('exit', function shutdown() { log.push('cu shutdown'); });
  proc.on('exit', () => { log.push('anon'); });
  for (const fn of nearMisses(log)) proc.on('exit', fn);
  const before = proc.listeners('exit');
  assert.equal(before.length, 8);
  const { value, lines } = await captureConsole('warn', () => sd.detachSdkExitKillAll(proc));
  assert.equal(value, 1);
  assert.deepEqual(lines, [], '找到了就不记没找到的日志');
  assert.deepEqual(proc.listeners('exit'), before.filter((f) => f !== tracker.exitListener));
  proc.emit('exit', 0);
  assert.deepEqual(log, ['terminal killAll', 'remote-control killAll', 'cu shutdown', 'anon', 'near killAll(1)', 'near killAllHelpers', 'near killAll(0)']);
});
await check('识别函数:压缩写法与带空白写法都认;具名 killAll、近似写法、绑定过的函数、改写 toString 的函数、非函数都不认', async () => {
  const log = [];
  assert.equal(sd.isSdkExitKillAllListener(new SdkLikeTracker(log).exitListener), true);
  assert.equal(sd.isSdkExitKillAllListener(new SdkLikeTrackerSpaced(log).exitListener), true);
  assert.equal(sd.isSdkExitKillAllListener(namedKillAll(log, 'x')), false);
  for (const fn of nearMisses(log)) assert.equal(sd.isSdkExitKillAllListener(fn), false, String(fn));
  assert.equal(sd.isSdkExitKillAllListener(new SdkLikeTracker(log).exitListener.bind(null)), false, '绑定过的函数源码是 [native code]');
  const spoof = () => {}; spoof.toString = () => '()=>this.killAll()';
  assert.equal(sd.isSdkExitKillAllListener(spoof), false, '按 Function.prototype.toString 取源码,不认自定义 toString');
  for (const v of [null, undefined, '()=>this.killAll()', {}]) assert.equal(sd.isSdkExitKillAllListener(v), false);
});
await check('同一进程里有两份开发包实例(两个监听)→ 都摘,返回 2;具名 killAll 保留', async () => {
  const log = [];
  const proc = new EventEmitter();
  new SdkLikeTracker(log).track(proc);
  proc.once('exit', namedKillAll(log, 'terminal killAll'));
  new SdkLikeTrackerSpaced(log).track(proc);
  assert.equal(await sd.detachSdkExitKillAll(proc), 2);
  proc.emit('exit', 0);
  assert.deepEqual(log, ['terminal killAll']);
});
await check('没找到 → 返回 0、监听原样、记一行没找到的日志;取监听抛错 → 返回 0、记一行失败日志,不抛错', async () => {
  const log = [];
  const proc = new EventEmitter();
  proc.once('exit', namedKillAll(log, 'terminal killAll'));
  proc.on('exit', () => { log.push('anon'); });
  const before = proc.listeners('exit');
  const r1 = await captureConsole('warn', () => sd.detachSdkExitKillAll(proc));
  assert.equal(r1.value, 0);
  assert.deepEqual(proc.listeners('exit'), before);
  assert.equal(r1.lines.length, 1);
  assert.match(r1.lines[0], /^\[shutdown\] sdk exit hook not found/);
  const broken = { listeners() { throw new Error('boom'); }, off() {} };
  const r2 = await captureConsole('error', () => sd.detachSdkExitKillAll(broken));
  assert.deepEqual([r2.value, r2.lines], [0, ['[shutdown] detach sdk exit hook failed: boom']]);
});

console.log('[子进程里真发 SIGTERM]');
const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'r223-sdk-exit-'));
// 「后端」子进程:仿开发包在真 process 上挂 exit 监听、追踪一个「命令行」孙进程(收到 SIGTERM 记 term 并退出,否则 600 毫秒后记
// done、自己结束);另挂一个具名 exit 监听(仿终端)写一行 terminal-exit。mode=signal 走 installShutdownSignals;mode=direct-exit 是
// 别的退出路径(收到 SIGTERM 直接 process.exit(0))。孙进程就绪后打印 ready <孙进程号>。
function startBackend(mode, marker) {
  const cliCode = `
    const fs = require('fs');
    process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(marker)}, 'term'); process.exit(0); });
    setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'done'); }, 600);
    process.stdout.write('up\\n');
  `;
  const code = `
    import { writeSync } from 'node:fs';
    import { spawn } from 'node:child_process';
    const sd = await import(${JSON.stringify(SHUTDOWN_URL.href)});
    class Tracker {
      #e = new Set();
      #n=()=>this.killAll();
      track(c) { this.#e.add(c); process.on('exit', this.#n); }
      killAll() { for (const c of this.#e) if (!c.killed) c.kill('SIGTERM'); }
    }
    const cli = spawn(process.execPath, ['-e', ${JSON.stringify(cliCode)}], { stdio: ['ignore', 'pipe', 'ignore'] });
    new Tracker().track(cli);
    process.once('exit', function killAll() { writeSync(1, 'terminal-exit\\n'); });
    if (${JSON.stringify(mode)} === 'signal') sd.installShutdownSignals();
    else process.on('SIGTERM', () => process.exit(0));
    let up = '';
    cli.stdout.on('data', (d) => { up += d; if (up.includes('up')) writeSync(1, 'ready ' + cli.pid + '\\n'); });
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const ready = new Promise((resolve) => child.stdout.on('data', (d) => { out += d; const m = /ready (\d+)/.exec(out); if (m) resolve(Number(m[1])); }));
  const exited = new Promise((resolve) => child.once('exit', (codeNum, signal) => resolve({ code: codeNum, signal })));
  return { child, ready, exited, stdout: () => out, stderr: () => err };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function runCase(mode, sig = 'SIGTERM') {
  const marker = path.join(tmpRoot, `${mode}-${sig}.txt`);
  const b = startBackend(mode, marker);
  const cliPid = await b.ready;
  b.child.kill(sig);
  const ex = await b.exited;
  let result = null;
  for (let i = 0; i < 60 && result === null; i += 1) {
    if (fs.existsSync(marker)) result = fs.readFileSync(marker, 'utf8');
    else await sleep(50);
  }
  for (let i = 0; i < 20 && alive(cliPid); i += 1) await sleep(50);
  if (alive(cliPid)) process.kill(cliPid, 'SIGKILL'); // 只结束本用例起、记下进程号的孙进程
  return { ex, result, stdout: b.stdout(), stderr: b.stderr() };
}
try {
  await check('installShutdownSignals 收到 SIGTERM 退出:孙进程收不到 SIGTERM、把活干完(done);终端那种 exit 监听照跑一次;退出码 0;不记没找到的日志', async () => {
    const r = await runCase('signal');
    assert.deepEqual([r.ex.code, r.ex.signal], [0, null], `stderr: ${r.stderr}`);
    assert.equal(r.result, 'done', '「命令行」孙进程应把手上的活干完,不被结束');
    assert.equal(r.stdout.split('\n').filter((l) => l === 'terminal-exit').length, 1);
    assert.doesNotMatch(r.stderr, /sdk exit hook not found/);
  });
  await check('第二批第 23 条:installShutdownSignals 收到 SIGINT 不摘 → 仿开发包的 exit 监听向孙进程发 SIGTERM(term,命令行随后端结束);终端那种 exit 监听照跑一次;退出码 0', async () => {
    const r = await runCase('signal', 'SIGINT');
    assert.deepEqual([r.ex.code, r.ex.signal], [0, null], `stderr: ${r.stderr}`);
    assert.equal(r.result, 'term');
    assert.equal(r.stdout.split('\n').filter((l) => l === 'terminal-exit').length, 1);
  });
  await check('对照:别的退出路径(直接 process.exit(0))不摘 → 仿开发包的 exit 监听向孙进程发 SIGTERM(term)', async () => {
    const r = await runCase('direct-exit');
    assert.deepEqual([r.ex.code, r.ex.signal], [0, null], `stderr: ${r.stderr}`);
    assert.equal(r.result, 'term');
    assert.equal(r.stdout.split('\n').filter((l) => l === 'terminal-exit').length, 1);
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('[守卫:现装开发包]');
await check('服务端导入的开发包里仍是 `#x=()=>this.killAll()` 在 track 时挂到 process 的 exit 上,且没有别的 exit / 结束信号钩子', async () => {
  const req = createRequire(new URL('../../server/index.js', import.meta.url));
  const entry = req.resolve('@anthropic-ai/claude-agent-sdk');
  const version = JSON.parse(fs.readFileSync(path.join(path.dirname(entry), 'package.json'), 'utf8')).version;
  const src = fs.readFileSync(entry, 'utf8');
  const why = `开发包升级后这条红了,要重新确认退出时命令行进程的去向(server/utils/shutdown.js 的 detachSdkExitKillAll 按 0.3.318 核对;现装 ${version},入口 ${path.basename(entry)})`;
  assert.equal(path.basename(entry), 'sdk.mjs', why);
  assert.match(src, /#([A-Za-z_$][\w$]*)=\(\)=>this\.killAll\(\);track\([\w$]*\)\{[^}]*process\.on\("exit",this\.#\1\)/, why);
  const exitHooks = src.match(/(?<![\w$.])process\.(?:on|once|addListener|prependListener|prependOnceListener)\("exit"/g) || [];
  assert.equal(exitHooks.length, 2, `${why}:0.3.318 里挂在 process 上的 exit 监听共 2 处(这一个与 onExit 上下文那一个)`);
  const sigHooks = src.match(/(?<![\w$.])process\.(?:on|once|addListener|prependListener|prependOnceListener)\("SIG(?:TERM|INT)"/g) || [];
  assert.equal(sigHooks.length, 0, `${why}:0.3.318 不自己处理 SIGTERM / SIGINT`);
});

await check('第二批第 23 条:外壳替换版本不符的旧后端(kill_stale_backend)非 Windows 发 SIGINT、Windows 分支不变;退出应用按端口结束复用的后端仍发 SIGTERM', async () => {
  const rs = fs.readFileSync(new URL('../../src-tauri/src/lib.rs', import.meta.url), 'utf8');
  const fnBody = (name) => { const at = rs.indexOf(`fn ${name}(`); assert.ok(at > 0, name); return rs.slice(at, rs.indexOf('\n}\n', at)); };
  assert.match(fnBody('kill_stale_backend'), /lsof -ti tcp:\{port\} -sTCP:LISTEN \| xargs kill -INT/);
  assert.doesNotMatch(fnBody('kill_stale_backend'), /kill -TERM/);
  assert.match(fnBody('kill_stale_backend'), /do taskkill \/F \/PID %a/, 'Windows 分支不变');
  assert.match(fnBody('terminate_port_backend'), /xargs kill -TERM/);
});
await check('第二批第 18 条:开发包仍把选项 onProcessSpawned 交给起命令行的那一层、起进程后以进程号调用;chat.js 起命令行时传了它', async () => {
  const req = createRequire(new URL('../../server/index.js', import.meta.url));
  const entry = req.resolve('@anthropic-ai/claude-agent-sdk');
  const src = fs.readFileSync(entry, 'utf8');
  const why = '开发包升级后这条红了:核对接口的 busyBy 靠 onProcessSpawned 记下本后端起的命令行进程号(routes/chat.js;0.3.318 核对过,类型声明里没有这个选项)';
  assert.match(src, /onProcessSpawned:[\w$]+\?\.onProcessSpawned/, why);
  assert.match(src, /this\.options\.onProcessSpawned\([\w$]+\.pid,/, why);
  const chatSrc = fs.readFileSync(new URL('../../server/routes/chat.js', import.meta.url), 'utf8');
  assert.match(chatSrc, /onProcessSpawned: \(pid\) => \{/, 'chat.js 起命令行的选项里有 onProcessSpawned');
});

const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r223-sdk-exit-hook: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
