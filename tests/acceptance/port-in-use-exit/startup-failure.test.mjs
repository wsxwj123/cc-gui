// B1-B3:启动时监听失败 -> 提示 + 退出码 1 + crash.log
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  freePort, placeholder, startBackend, stopBackend, removeHomes, readCrashLines, crashHas,
} from './harness.mjs';

after(() => removeHomes());

// B1、B2 的后端各只起一次;B3 复用它们的家目录。后端在函数内一律结束(自己退出或超时后被结束)。
async function runBusy() {
  const port = await freePort();
  const ph = await placeholder('127.0.0.1', port);
  let b;
  try {
    b = startBackend({ host: '127.0.0.1', port });
    const exitedInTime = await b.waitExit(10000);
    return { port, b, exitedInTime, exit: b.exit, stdout: b.stdout, stderr: b.stderr, home: b.home };
  } finally {
    await stopBackend(b);
    await ph.close();
  }
}
async function runBadAddr() {
  const port = await freePort();
  let b;
  try {
    b = startBackend({ host: '192.0.2.1', port });
    const exitedInTime = await b.waitExit(10000);
    return { port, b, exitedInTime, exit: b.exit, stdout: b.stdout, stderr: b.stderr, home: b.home };
  } finally {
    await stopBackend(b);
  }
}
let busyP; let badP;
const busy = () => (busyP ??= runBusy());
const badAddr = () => (badP ??= runBadAddr());

test('B1 启动时端口被占:10 秒内以退出码 1 退出并打印占用提示', { timeout: 30000 }, async () => {
  const r = await busy();
  const all = r.stdout + r.stderr;
  assert.equal(r.exitedInTime, true, '端口被占时后端应在 10 秒内自己退出');
  assert.equal(r.exit.code, 1, `退出码应为 1,实际 code=${r.exit.code} signal=${r.exit.signal}`);
  assert.ok(
    r.stderr.includes(`Port ${r.port} already in use. Run: npm run stop (then npm start)`),
    `stderr 应含端口占用提示,实际 stderr:${r.stderr}`,
  );
  assert.ok(r.stderr.includes('EADDRINUSE'), 'stderr 应含 EADDRINUSE');
  assert.ok(!all.includes('[uncaughtException]'), '日志不应出现 [uncaughtException]');
  assert.ok(!all.includes('server READY'), '日志不应出现 server READY');
});

test('B2 启动时地址不可用:10 秒内以退出码 1 退出并打印监听失败提示', { timeout: 30000 }, async () => {
  const r = await badAddr();
  const all = r.stdout + r.stderr;
  assert.equal(r.exitedInTime, true, '地址不可用时后端应在 10 秒内自己退出');
  assert.equal(r.exit.code, 1, `退出码应为 1,实际 code=${r.exit.code} signal=${r.exit.signal}`);
  assert.ok(
    r.stderr.includes(`Failed to listen on 192.0.2.1:${r.port}`),
    `stderr 应含 Failed to listen on 192.0.2.1:${r.port},实际 stderr:${r.stderr}`,
  );
  assert.ok(r.stderr.includes('EADDRNOTAVAIL'), 'stderr 应含 EADDRNOTAVAIL');
  assert.ok(!all.includes('already in use. Run: npm run stop'), '日志不应含端口占用提示');
  assert.ok(!all.includes('[uncaughtException]'), '日志不应出现 [uncaughtException]');
  assert.ok(!all.includes('server READY'), '日志不应出现 server READY');
});

test('B3 崩溃日志:B1、B2 的后端退出后各自 crash.log 有含错误码的 JSON 行', { timeout: 30000 }, async () => {
  const [r1, r2] = [await busy(), await badAddr()]; // 两个后端此时都已结束
  assert.equal(r1.b.done, true, 'B1 的后端应已结束');
  assert.equal(r2.b.done, true, 'B2 的后端应已结束');
  const rows1 = readCrashLines(r1.home);
  assert.ok(rows1, 'B1 家目录下应存在 .claude-gui/crash.log');
  assert.ok(crashHas(rows1, 'EADDRINUSE'), `B1 的 crash.log 应有 stack 含 EADDRINUSE 的 JSON 行,实际:${JSON.stringify(rows1)}`);
  const rows2 = readCrashLines(r2.home);
  assert.ok(rows2, 'B2 家目录下应存在 .claude-gui/crash.log');
  assert.ok(crashHas(rows2, 'EADDRNOTAVAIL'), `B2 的 crash.log 应有 stack 含 EADDRNOTAVAIL 的 JSON 行,实际:${JSON.stringify(rows2)}`);
});
