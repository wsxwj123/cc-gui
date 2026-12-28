#!/usr/bin/env node
// r322 白盒单测：crash.log 滑窗限流、20 MiB 运行期硬上限、断管识别、同步重入锁、
// createCrashGuard 串联真实 writeCrashLog 联动限流、仅源自 stderr 的断流止血与异常/符号链容错。
// 纪律：全部样本使用 mkdtempSync 并在 finally 中 rmSync 清理，不碰真实 ~/.claude-gui 与受保护端口。
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, readFileSync, writeFileSync, statSync, rmSync, unlinkSync,
  symlinkSync, existsSync,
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
    const nearCjkCap = MAX_CRASH_LOG_BYTES - Math.floor(cjkMinBytes / 2);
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

// 4. createCrashGuard 同步重入锁 + 串联真实 writeCrashLog 单一限流源联动（不互相遮蔽）
{
  // 4a: 同步重入锁（writeCrash / safeStderr 内部同步重入被拦截；不同 kind 独立；finally 正确释放）
  {
    const crashCalls = [];
    const stderrCalls = [];
    let reentryStep = 0;

    const guard = createCrashGuard({
      writeCrash: (type, err) => {
        crashCalls.push({ type, msg: err?.message || String(err) });
        if (reentryStep === 0) {
          reentryStep += 1;
          const r = guard.handle('uncaughtException', new Error('reentrant-from-writeCrash'));
          assert.equal(r.handled, false);
          assert.equal(r.reason, 'reentrant');
        }
        return true;
      },
      safeStderr: (...args) => {
        stderrCalls.push(args);
        if (reentryStep === 1) {
          reentryStep += 1;
          const r = guard.handle('uncaughtException', new Error('reentrant-from-safeStderr'));
          assert.equal(r.handled, false);
          assert.equal(r.reason, 'reentrant');
          const other = guard.handle('unhandledRejection', new Error('other-kind-ok'));
          assert.equal(other.handled, true);
        }
      },
    });

    const first = guard.handle('uncaughtException', new Error('first'));
    assert.equal(first.handled, true);
    assert.equal(crashCalls.length, 2, 't4a: 仅首条 uncaughtException + 独立 kind unhandledRejection 落盘，两次同步重入全拦截');
    assert.equal(stderrCalls.length, 2, 't4a: safeStderr 仅执行 2 次，无递归暴涨');

    // 验证 finally 释放重入锁，且外部自定义 writeCrash 返回 false 时跳过 safeStderr
    const next = guard.handle('uncaughtException', new Error('after-unlock'));
    assert.equal(next.handled, true, 't4a: 重入锁释放后正常放行');
    assert.equal(crashCalls.length, 3);
    assert.equal(stderrCalls.length, 3);

    const suppressed = guard.handle('uncaughtException', new Error('suppressed'), () => false);
    assert.equal(suppressed.handled, false, 't4a: 自定义 writeFn 明确返回 false 时跳过 stderr');
    assert.equal(stderrCalls.length, 3);
  }

  // 4b: 串联真实 writeCrashLog：35 次连续触发 -> crash.log 恰好 21 行（20 条正常 + 第 21 条 crashLogRateLimited 摘要）、
  //     safeStderr 恰好 20 次；跨窗后两者同步恢复；纯 io_error 时低频报错仍输出 safeStderr
  const dir = mkdtempSync(join(tmpdir(), 'cgui-r322-guard-real-'));
  const dirIoErr = mkdtempSync(join(tmpdir(), 'cgui-r322-guard-ioerr-'));
  try {
    let stderrCalls = 0;
    const guard = createCrashGuard({
      writeCrash: (type, err) => writeCrashLog(type, err, dir),
      safeStderr: () => { stderrCalls += 1; },
    });

    for (let i = 0; i < 35; i += 1) {
      const err = new Error(`guard-storm-${i}`);
      const res = guard.handle('uncaughtException', err, () => writeCrashLog('uncaughtException', err, dir));
      if (i < CRASH_RATE_MAX_PER_WINDOW) {
        assert.equal(res.handled, true, `t4b: 第 ${i + 1} 次应放行`);
      } else {
        assert.equal(res.handled, false, `t4b: 第 ${i + 1} 次命中限流应静音`);
        assert.equal(res.reason, 'rate_limited', `t4b: 第 ${i + 1} 次原因应为 rate_limited`);
      }
    }

    const lines = readFileSync(join(dir, 'crash.log'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 21, `t4b: crash.log 应恰好 21 行（20 正常 + 1 限流摘要），实际=${lines.length}`);
    const parsed = lines.map((l) => JSON.parse(l));
    assert.equal(parsed[20].type, 'crashLogRateLimited', 't4b: 第 21 行须真实落盘 crashLogRateLimited 摘要');
    assert.equal(stderrCalls, 20, `t4b: safeStderr 应恰好调用 20 次（绝非 35 次），实际=${stderrCalls}`);

    // 跨窗后恢复落盘与 safeStderr
    await sleep(CRASH_RATE_WINDOW_MS + 80);
    const afterErr = new Error('guard-after-window');
    const afterRes = guard.handle('uncaughtException', afterErr, () => writeCrashLog('uncaughtException', afterErr, dir));
    assert.equal(afterRes.handled, true, 't4b: 跨窗后应恢复放行');
    const linesAfter = readFileSync(join(dir, 'crash.log'), 'utf8').trim().split('\n');
    assert.equal(linesAfter.length, 22, 't4b: 跨窗后 crash.log 应新增第 22 行');
    assert.equal(stderrCalls, 21, 't4b: 跨窗后 safeStderr 应恢复调用');

    // 20 MiB 硬上限态时同步静音 safeStderr
    writeFileSync(join(dir, 'crash.log'), Buffer.alloc(MAX_CRASH_LOG_BYTES, 0x65));
    const capRes = guard.handle('uncaughtException', new Error('capped-err'), () => writeCrashLog('uncaughtException', new Error('capped-err'), dir));
    assert.equal(capRes.handled, false, 't4b: 达到 20 MiB 硬上限应跳过 stderr');
    assert.equal(capRes.reason, 'capped');
    assert.equal(stderrCalls, 21, 't4b: 硬上限态不得再调用 safeStderr');

    // 纯底层 io_error（crash.log 为目录，未限流未超上限）仍输出 safeStderr 保留低频可见性
    mkdirSync(join(dirIoErr, 'crash.log'));
    let ioErrStderrCalls = 0;
    const ioGuard = createCrashGuard({
      writeCrash: (type, err) => writeCrashLog(type, err, dirIoErr),
      safeStderr: () => { ioErrStderrCalls += 1; },
    });
    const ioRes = ioGuard.handle('uncaughtException', new Error('disk-readonly-sim'), () => writeCrashLog('uncaughtException', new Error('disk-readonly-sim'), dirIoErr));
    assert.equal(ioRes.handled, true, 't4b: 纯 io_error 且未限流时应允许输出 stderr');
    assert.equal(ioErrStderrCalls, 1, 't4b: 纯 io_error 低频报错仍须可见于 stderr');

    passed += 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dirIoErr, { recursive: true, force: true });
  }
}

// 5. createCrashGuard stderr 断流收窄与幂等止血：仅明确源自 stderr 的断管触发退出，严禁误杀非 stderr 来源的 EPIPE/EOF/ERR_STREAM_DESTROYED
{
  const epipeErr = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  const eofErr = Object.assign(new Error('write EOF'), { code: 'EOF' });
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

  // 5b: stderr 完好时，uncaughtException 收到网络/WS/子进程 pipe 的 EPIPE/EOF/ERR_STREAM_DESTROYED 绝不误杀
  {
    let exitCalls = 0;
    let crashCalls = 0;
    let stderrCalls = 0;
    const guard = createCrashGuard({
      writeCrash: () => { crashCalls += 1; return true; },
      safeStderr: () => { stderrCalls += 1; },
      onBrokenStderr: () => { exitCalls += 1; },
    });

    for (const err of [epipeErr, eofErr, destroyedErr]) {
      const r = guard.handle('uncaughtException', err);
      assert.equal(r.handled, true, `t5b: stderr 完好时 ${err.code} 应按普通异常落盘打印`);
      assert.equal(r.brokenPipe, false, `t5b: ${err.code} 不得误判为 stderr 断流`);
    }

    assert.equal(guard.isStderrBroken(), false, 't5b: 不得置位 isStderrBroken()');
    assert.equal(exitCalls, 0, 't5b: 不得触发 onBrokenStderr 误杀后端');
    assert.equal(crashCalls, 3, 't5b: 3 次非 stderr 断管异常均应正常写入 crash.log');
    assert.equal(stderrCalls, 3, 't5b: 3 次均应正常调用 safeStderr');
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
    assert.equal(guard.isStderrBroken(), true);
    assert.equal(stderrAttempts, 1, 't5c: 首次同步 EPIPE 后立即停写 stderr');
    assert.equal(crashCalls, 1, 't5c: 仅落 1 条 stderrBroken');
    assert.equal(exitCalls, 1, 't5c: onBrokenStderr 严格仅执行 1 次');
  }

  passed += 1;
}

// 6. 极端输入容错 + 目录/符号链防护（不抛错、不跟随符号链写盘）
{
  const dirWeird = mkdtempSync(join(tmpdir(), 'cgui-r322-weird-'));
  const dirAsFile = mkdtempSync(join(tmpdir(), 'cgui-r322-dir-'));
  const dirSym = mkdtempSync(join(tmpdir(), 'cgui-r322-sym-'));
  try {
    // 6a: 各类极端 err / type 输入均不抛错并落盘为合法 JSON 行
    const circularObj = { label: 'circ' };
    circularObj.self = circularObj;

    const circularNullProto = Object.create(null);
    circularNullProto.self = circularNullProto;

    const throwingStackGetter = {};
    Object.defineProperty(throwingStackGetter, 'stack', {
      enumerable: true,
      get() { throw new Error('stack-getter-boom'); },
    });

    const throwingToStringType = {
      toString() { throw new Error('type-toString-boom'); },
    };

    const weirdCases = [
      ['uncaughtException', circularObj],
      ['uncaughtException', circularNullProto],
      ['uncaughtException', throwingStackGetter],
      ['uncaughtException', Object.create(null)],
      ['uncaughtException', Symbol('err-sym')],
      ['uncaughtException', null],
      ['uncaughtException', undefined],
      [Object.create(null), new Error('null-proto-type')],
      [throwingToStringType, new Error('throw-toString-type')],
      [Symbol('type-sym'), new Error('symbol-type')],
    ];
    for (let i = 0; i < weirdCases.length; i += 1) {
      const [type, err] = weirdCases[i];
      assert.equal(
        writeCrashLog(type, err, dirWeird),
        true,
        `t6a: 极端输入 #${i} 应安全落盘且不抛错`,
      );
    }
    const weirdLines = readFileSync(join(dirWeird, 'crash.log'), 'utf8').trim().split('\n');
    assert.equal(weirdLines.length, weirdCases.length, 't6a: 极端输入全部落盘为合法行');
    for (const line of weirdLines) {
      const rec = JSON.parse(line);
      assert.equal(typeof rec.type, 'string');
      assert.equal(typeof rec.stack, 'string');
      assert.ok(Number.isFinite(rec.ts));
    }

    // 非法 dir 入参也不得抛错
    assert.equal(writeCrashLog('uncaughtException', new Error('bad-dir'), null), false, 't6a: 非法 dir 返回 false 不抛错');

    // 6b: crash.log 路径本身是目录 -> 返回 false，不抛错
    mkdirSync(join(dirAsFile, 'crash.log'));
    assert.equal(
      writeCrashLog('uncaughtException', new Error('dir-collision'), dirAsFile),
      false,
      't6b: crash.log 为目录时应返回 false 且不抛错',
    );

    // 6c: POSIX 符号链防护（普通符号链 + 悬空符号链均拒绝写入）
    if (process.platform !== 'win32') {
      const realTarget = join(dirSym, 'real-target.log');
      writeFileSync(realTarget, 'sentinel-content\n');
      const liveLinkDir = join(dirSym, 'live-link');
      mkdirSync(liveLinkDir);
      symlinkSync(realTarget, join(liveLinkDir, 'crash.log'));

      assert.equal(
        writeCrashLog('uncaughtException', new Error('via-live-symlink'), liveLinkDir),
        false,
        't6c: 指向普通文件的符号链必须拒绝写入',
      );
      assert.equal(
        readFileSync(realTarget, 'utf8'),
        'sentinel-content\n',
        't6c: 不得透过符号链改写目标文件',
      );

      const danglingTarget = join(dirSym, 'never-create.log');
      const danglingLinkDir = join(dirSym, 'dangling-link');
      mkdirSync(danglingLinkDir);
      symlinkSync(danglingTarget, join(danglingLinkDir, 'crash.log'));

      assert.equal(
        writeCrashLog('uncaughtException', new Error('via-dangling-symlink'), danglingLinkDir),
        false,
        't6c: 悬空符号链必须拒绝写入',
      );
      assert.equal(
        existsSync(danglingTarget),
        false,
        't6c: 不得跟随悬空符号链创建目标文件',
      );
    }

    passed += 1;
  } finally {
    rmSync(dirWeird, { recursive: true, force: true });
    rmSync(dirAsFile, { recursive: true, force: true });
    rmSync(dirSym, { recursive: true, force: true });
  }
}

console.log(`check-r322-crashlog-epipe: PASS (${passed} groups)`);
