#!/usr/bin/env node
// r322 白盒单测：crash.log 滑窗限流、20 MiB 运行期硬上限、断管识别、同步重入锁与 stderr 断流幂等止血。
// 纪律：全部样本使用 mkdtempSync 并在 finally 中 rmSync 清理，不碰真实 ~/.claude-gui 与受保护端口。
import assert from 'node:assert/strict';
import {
  mkdtempSync, readFileSync, writeFileSync, statSync, rmSync, unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  writeCrashLog,
  rotateLogIfBig,
  isBrokenPipeError,
  createCrashGuard,
  MAX_CRASH_LOG_BYTES,
  CRASH_RATE_WINDOW_MS,
  CRASH_RATE_MAX_PER_WINDOW,
} from '../../server/routes/client-log.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;

// 1. isBrokenPipeError：识别 EPIPE / ERR_STREAM_DESTROYED / EOF（含 cause.code），拒绝非断管与非对象入参
{
  const makeCodeErr = (code) => Object.assign(new Error(`err:${code}`), { code });
  assert.equal(isBrokenPipeError(makeCodeErr('EPIPE')), true, 't1: 识别 EPIPE');
  assert.equal(isBrokenPipeError(makeCodeErr('ERR_STREAM_DESTROYED')), true, 't1: 识别 ERR_STREAM_DESTROYED');
  assert.equal(isBrokenPipeError(makeCodeErr('EOF')), true, 't1: 识别 EOF');

  const wrappedEpipe = new Error('wrapped', { cause: makeCodeErr('EPIPE') });
  const wrappedDestroyed = new Error('wrapped', { cause: makeCodeErr('ERR_STREAM_DESTROYED') });
  const wrappedEof = new Error('wrapped', { cause: makeCodeErr('EOF') });
  assert.equal(isBrokenPipeError(wrappedEpipe), true, 't1: 识别 cause.code=EPIPE');
  assert.equal(isBrokenPipeError(wrappedDestroyed), true, 't1: 识别 cause.code=ERR_STREAM_DESTROYED');
  assert.equal(isBrokenPipeError(wrappedEof), true, 't1: 识别 cause.code=EOF');

  assert.equal(isBrokenPipeError(makeCodeErr('ENOENT')), false, 't1: 拒绝 ENOENT');
  assert.equal(isBrokenPipeError(new Error('wrapped', { cause: makeCodeErr('ENOENT') })), false, 't1: 拒绝 cause=ENOENT');
  assert.equal(isBrokenPipeError(new Error('plain')), false, 't1: 拒绝无 code 的普通 Error');
  assert.equal(isBrokenPipeError(null), false, 't1: 拒绝 null 且不抛错');
  assert.equal(isBrokenPipeError(undefined), false, 't1: 拒绝 undefined 且不抛错');
  assert.equal(isBrokenPipeError('EPIPE'), false, 't1: 拒绝字符串');
  assert.equal(isBrokenPipeError(32), false, 't1: 拒绝数字');
  assert.equal(isBrokenPipeError({}), false, 't1: 拒绝空对象');
  passed += 1;
}

// 2. writeCrashLog 滑窗限流：1000ms 内第 1..20 条成功，超限落 1 条 crashLogRateLimited 摘要后拒绝，
//    跨窗口后恢复写入，且不同目录分桶独立互不干扰
{
  assert.equal(CRASH_RATE_WINDOW_MS, 1000, 't2: 滑窗常量应为 1000ms');
  assert.equal(CRASH_RATE_MAX_PER_WINDOW, 20, 't2: 每窗口上限常量应为 20');

  const dirA = mkdtempSync(join(tmpdir(), 'cgui-r322-rate-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'cgui-r322-rate-b-'));
  try {
    let okCount = 0;
    for (let i = 0; i < 35; i += 1) {
      const ok = writeCrashLog('uncaughtException', new Error(`burst-${i}`), dirA);
      if (i < CRASH_RATE_MAX_PER_WINDOW) {
        assert.equal(ok, true, `t2: 第 ${i + 1} 条应写入成功`);
        okCount += 1;
      } else {
        assert.equal(ok, false, `t2: 第 ${i + 1} 条超限应返回 false`);
      }
    }
    assert.equal(okCount, 20, 't2: 窗口内恰好成功 20 条');

    // 不同目录分桶独立：dirA 已限流时，dirB 首条应立即成功
    assert.equal(
      writeCrashLog('uncaughtException', new Error('dirB-first'), dirB),
      true,
      't2: 不同目录分桶应互不干扰',
    );

    const linesBeforeReset = readFileSync(join(dirA, 'crash.log'), 'utf8').trim().split('\n');
    assert.equal(
      linesBeforeReset.length,
      21,
      `t2: dirA 应落盘 20 条正常 + 1 条限流摘要，实际=${linesBeforeReset.length}`,
    );
    const parsed = linesBeforeReset.map((l) => JSON.parse(l));
    assert.equal(parsed[0].type, 'uncaughtException');
    assert.ok(parsed[0].stack.includes('burst-0'));
    assert.equal(parsed[19].type, 'uncaughtException');
    assert.ok(parsed[19].stack.includes('burst-19'));
    assert.equal(parsed[20].type, 'crashLogRateLimited', 't2: 第 21 条须为 crashLogRateLimited 摘要');
    assert.ok(parsed[20].stack.includes('rate limited'), 't2: 摘要须说明被限流');

    // 等待超过 1000ms 滑窗后应自动重置恢复写入
    await sleep(CRASH_RATE_WINDOW_MS + 80);
    assert.equal(
      writeCrashLog('uncaughtException', new Error('after-window-reset'), dirA),
      true,
      't2: 跨窗口后应恢复写入',
    );
    const linesAfterReset = readFileSync(join(dirA, 'crash.log'), 'utf8').trim().split('\n');
    assert.equal(linesAfterReset.length, 22, 't2: 跨窗口后应新增第 22 条');
    const last = JSON.parse(linesAfterReset[21]);
    assert.equal(last.type, 'uncaughtException');
    assert.ok(last.stack.includes('after-window-reset'));
    passed += 1;
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
}

// 3. writeCrashLog 20 MiB 运行期硬上限：刚好越界与已超上限均返回 false 且 0 字节增长；删除/轮转后恢复可写
{
  assert.equal(MAX_CRASH_LOG_BYTES, 20 * 1024 * 1024, 't3: 硬上限常量应为 20 MiB');

  const dir = mkdtempSync(join(tmpdir(), 'cgui-r322-cap-'));
  try {
    const file = join(dir, 'crash.log');

    // 3a: 刚好距 20 MiB 仅剩 16 字节，追加一行必然越界 -> 拒绝且 0 字节增长
    const nearCap = MAX_CRASH_LOG_BYTES - 16;
    writeFileSync(file, Buffer.alloc(nearCap, 0x61));
    assert.equal(
      writeCrashLog('uncaughtException', new Error('near-cap-overflow'), dir),
      false,
      't3a: 追加后越界 20 MiB 必须返回 false',
    );
    assert.equal(statSync(file).size, nearCap, 't3a: 越界拒绝时不得增长任何字节');

    // 3b: 已超 20 MiB -> 拒绝且 0 字节增长
    const overCap = MAX_CRASH_LOG_BYTES + 4096;
    writeFileSync(file, Buffer.alloc(overCap, 0x62));
    assert.equal(
      writeCrashLog('uncaughtException', new Error('over-cap'), dir),
      false,
      't3b: 已超 20 MiB 必须返回 false',
    );
    assert.equal(statSync(file).size, overCap, 't3b: 已超上限时不得增长任何字节');

    // 3c: 轮转（rotateLogIfBig）后恢复可写
    assert.equal(rotateLogIfBig(file), true, 't3c: 超阈值文件应被轮转');
    assert.equal(
      writeCrashLog('uncaughtException', new Error('after-rotate'), dir),
      true,
      't3c: 轮转后应恢复可写',
    );
    const rotatedRows = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rotatedRows.length, 1);
    assert.ok(rotatedRows[0].stack.includes('after-rotate'));

    // 3d: 再次写满后删除文件也能恢复可写
    writeFileSync(file, Buffer.alloc(MAX_CRASH_LOG_BYTES, 0x63));
    assert.equal(writeCrashLog('uncaughtException', new Error('exact-cap'), dir), false, 't3d: 等于 20 MiB 必须返回 false');
    unlinkSync(file);
    assert.equal(writeCrashLog('uncaughtException', new Error('after-unlink'), dir), true, 't3d: 删除后应恢复可写');
    const unlinkedRows = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(unlinkedRows.length, 1);
    assert.ok(unlinkedRows[0].stack.includes('after-unlink'));

    // 3e: 多字节 UTF-8 字符按字节长度而非 UTF-16 字符长度判定，绝不突破 20 MiB
    const cjkReason = '中文异常'.repeat(40); // 160 chars = 480 UTF-8 bytes
    const cjkMinBytes = Buffer.byteLength(cjkReason, 'utf8');
    const nearCjkCap = MAX_CRASH_LOG_BYTES - Math.floor(cjkMinBytes / 2); // UTF-16 length 可能小于剩余，但 UTF-8 字节数必越界
    writeFileSync(file, Buffer.alloc(nearCjkCap, 0x64));
    assert.equal(
      writeCrashLog('unhandledRejection', cjkReason, dir),
      false,
      't3e: 多字节 UTF-8 越界 20 MiB 必须返回 false',
    );
    assert.equal(statSync(file).size, nearCjkCap, 't3e: 多字节 UTF-8 越界拒绝时 0 字节增长');
    passed += 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 4. createCrashGuard 同步重入锁与入口滑窗限流：writeCrash / safeStderr 内部同步重入被拦截且不死锁
{
  const crashCalls = [];
  const stderrCalls = [];
  let fakeNow = 10_000;
  let reentryCount = 0;

  const guard = createCrashGuard({
    maxPerWindow: 3,
    windowMs: 1000,
    now: () => fakeNow,
    writeCrash: (type, err) => {
      crashCalls.push({ type, msg: err?.message || String(err) });
      if (reentryCount === 0) {
        reentryCount += 1;
        // writeCrash 内部触发同步重入，应被同 kind 重入锁拦截
        const r = guard.handle('uncaughtException', new Error('reentrant-from-writeCrash'));
        assert.equal(r.handled, false);
        assert.equal(r.reason, 'reentrant');
      }
    },
    safeStderr: (...args) => {
      stderrCalls.push(args);
      if (reentryCount === 1) {
        reentryCount += 1;
        // safeStderr 内部触发同步重入，应被同 kind 重入锁拦截
        const r = guard.handle('uncaughtException', new Error('reentrant-from-safeStderr'));
        assert.equal(r.handled, false);
        assert.equal(r.reason, 'reentrant');
        // 不同 kind（unhandledRejection）使用独立锁，不应被 uncaughtException 锁误挡
        const other = guard.handle('unhandledRejection', new Error('other-kind-ok'));
        assert.equal(other.handled, true);
      }
    },
  });

  const first = guard.handle('uncaughtException', new Error('first'));
  assert.equal(first.handled, true);
  assert.equal(crashCalls.length, 2, 't4: 仅首条 uncaughtException + 独立 kind unhandledRejection 落盘，两次同步重入全拦截');
  assert.equal(stderrCalls.length, 2, 't4: safeStderr 仅执行 2 次，无递归暴涨');

  // 验证 finally 正确释放重入锁 + 入口滑窗限流（窗口上限 3，已用 2 次，还能通过 1 次，第 4 次起被限流）
  const third = guard.handle('uncaughtException', new Error('third'));
  assert.equal(third.handled, true, 't4: 重入锁释放后第 3 次应放行');
  const fourth = guard.handle('uncaughtException', new Error('fourth-throttled'));
  assert.equal(fourth.handled, false, 't4: 超过窗口上限应拦截');
  assert.equal(fourth.reason, 'rate_limited');
  assert.equal(crashCalls.length, 3);
  assert.equal(stderrCalls.length, 3);

  // 推进时钟跨过 1000ms 后恢复放行
  fakeNow += 1000;
  const fifth = guard.handle('uncaughtException', new Error('fifth-after-reset'));
  assert.equal(fifth.handled, true, 't4: 跨窗后入口限流应重置');
  assert.equal(crashCalls.length, 4);
  assert.equal(stderrCalls.length, 4);
  passed += 1;
}

// 5. createCrashGuard stderr 断流幂等止血：多次触发断管错误，onBrokenStderr 仅执行 1 次，绝不再写 stderr
{
  const epipeErr = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  const destroyedErr = Object.assign(new Error('stream destroyed'), { code: 'ERR_STREAM_DESTROYED' });

  // 5a: 经 stderr.on('error') -> handleBrokenStderr 入口
  {
    let exitCalls = 0;
    let crashCalls = 0;
    let stderrCalls = 0;
    const guard = createCrashGuard({
      writeCrash: () => { crashCalls += 1; return true; },
      safeStderr: () => { stderrCalls += 1; },
      onBrokenStderr: () => { exitCalls += 1; },
    });

    assert.equal(guard.isStderrBroken(), false);
    assert.equal(guard.handleBrokenStderr(epipeErr), true, 't5a: 首次断流触发止血');
    assert.equal(guard.isStderrBroken(), true);
    assert.equal(guard.handleBrokenStderr(destroyedErr), false, 't5a: 第二次断流幂等忽略');
    guard.handle('uncaughtException', epipeErr);
    guard.handle('unhandledRejection', new Error('after-broken'));
    assert.equal(guard.writeStderr('should-not-write'), false, 't5a: 断流后 writeStderr 直接跳过');

    assert.equal(exitCalls, 1, 't5a: onBrokenStderr 严格仅执行 1 次');
    assert.equal(crashCalls, 1, 't5a: 断流后 crash.log 最多落 1 条，绝不重复写盘');
    assert.equal(stderrCalls, 0, 't5a: 断流后绝不写 stderr');
  }

  // 5b: 经 uncaughtException 收到 EPIPE 入口
  {
    let exitCalls = 0;
    let crashCalls = 0;
    let stderrCalls = 0;
    const guard = createCrashGuard({
      writeCrash: () => { crashCalls += 1; return true; },
      safeStderr: () => { stderrCalls += 1; },
      onBrokenStderr: () => { exitCalls += 1; },
    });

    const r1 = guard.handle('uncaughtException', epipeErr);
    assert.equal(r1.brokenPipe, true);
    const r2 = guard.handle('uncaughtException', destroyedErr);
    assert.equal(r2.brokenPipe, true);
    assert.equal(guard.handleBrokenStderr(epipeErr), false, 't5b: 已止血后 stderr error 不重复触发退出');
    assert.equal(guard.writeStderr('no-op'), false);

    assert.equal(exitCalls, 1, 't5b: onBrokenStderr 严格仅执行 1 次');
    assert.equal(crashCalls, 1, 't5b: 仅落 1 条记录');
    assert.equal(stderrCalls, 0, 't5b: 绝不写 stderr');
  }

  // 5c: writeStderr 同步抛 EPIPE 时自动转入一次性断流止血
  {
    let exitCalls = 0;
    let crashCalls = 0;
    let stderrAttempts = 0;
    const guard = createCrashGuard({
      writeCrash: () => { crashCalls += 1; return true; },
      safeStderr: () => {
        stderrAttempts += 1;
        throw epipeErr;
      },
      onBrokenStderr: () => { exitCalls += 1; },
    });

    assert.equal(guard.writeStderr('first-triggers-epipe'), false);
    assert.equal(guard.writeStderr('second-must-skip'), false);
    assert.equal(guard.handleBrokenStderr(epipeErr), false);
    assert.equal(stderrAttempts, 1, 't5c: 首次同步 EPIPE 后立即停写 stderr');
    assert.equal(crashCalls, 1, 't5c: 仅落 1 条 stderrBroken');
    assert.equal(exitCalls, 1, 't5c: onBrokenStderr 严格仅执行 1 次');
  }

  passed += 1;
}

console.log(`check-r322-crashlog-epipe: PASS (${passed} groups)`);
