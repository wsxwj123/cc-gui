import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  importPublic,
  deferred,
  sleep,
  withTempDir,
  withOpenSpy,
  withUnhandledRejectionGuard,
} from './_helpers.mjs';

const readCapped = await importPublic('server/utils/read-capped.js');
const {
  readRegularFileCapped,
  readRegularFileCappedBuffer,
  readRegularFileCappedSync,
  MCP_JSON_MAX_BYTES,
} = readCapped;

test('R01: 同路径与词法等价路径并发合并为 1 次底层打开，不同路径互不阻塞', async () => {
  await withTempDir('r256-rc-r01-', async (dir) => {
    const sub = path.join(dir, 'sub');
    await fs.promises.mkdir(sub);
    const fileA = path.join(dir, 'a.txt');
    const fileB = path.join(dir, 'b.txt');
    // 含 UTF-8 BOM，验证 readRegularFileCapped 不剥离 BOM
    const contentA = '\uFEFFhello-coalesce-A';
    const contentB = 'independent-B';
    await fs.promises.writeFile(fileA, contentA, 'utf8');
    await fs.promises.writeFile(fileB, contentB, 'utf8');

    const gateA = deferred();
    const order = [];

    try {
      await withOpenSpy(
        async ({ filePath, origOpen }) => {
          const pStr = String(filePath);
          if (pStr.endsWith('a.txt')) {
            await gateA.promise;
          }
          return await origOpen(filePath, 'r');
        },
        async (calls) => {
          const p1 = readRegularFileCapped(fileA, 1024);
          const p2 = readRegularFileCapped(path.join(dir, 'sub', '..', 'a.txt'), 1024);
          const p3 = readRegularFileCapped(path.join(dir, '.', 'a.txt'), 1024);
          const p4 = readRegularFileCapped(`${dir}//a.txt`, 1024);
          const p5 = readRegularFileCappedBuffer(path.join(dir, 'sub', '..', '.', 'a.txt'), 1024);

          // 不同路径 B 必须在 A 仍卡住时独立完成
          const resB = await readRegularFileCapped(fileB, 1024);
          order.push('B-done');
          assert.equal(resB, contentB);

          gateA.resolve();
          const [r1, r2, r3, r4, r5] = await Promise.all([p1, p2, p3, p4, p5]);
          order.push('A-done');

          assert.deepEqual(order, ['B-done', 'A-done']);
          assert.equal(r1, contentA);
          assert.equal(r2, contentA);
          assert.equal(r3, contentA);
          assert.equal(r4, contentA);
          assert.ok(Buffer.isBuffer(r5));
          assert.equal(r5.toString('utf8'), contentA);

          const openA = calls.filter((c) => String(c.filePath).endsWith('a.txt'));
          const openB = calls.filter((c) => String(c.filePath).endsWith('b.txt'));
          assert.equal(openA.length, 1, `同路径及词法等价并发打开次数应严格为 1，实际为 ${openA.length}`);
          assert.equal(openB.length, 1, `独立路径打开次数应为 1，实际为 ${openB.length}`);
        },
      );
    } finally {
      gateA.resolve();
    }
  });
});

test('R02: 并发读取 Buffer 副本隔离，原地篡改不影响其他并发 Buffer 与字符串调用方', async () => {
  await withTempDir('r256-rc-r02-', async (dir) => {
    const file = path.join(dir, 'iso.bin');
    const raw = 'buffer-isolation-payload-0123456789';
    await fs.promises.writeFile(file, raw, 'utf8');

    const gate = deferred();
    try {
      await withOpenSpy(
        async ({ filePath, origOpen }) => {
          await gate.promise;
          return await origOpen(filePath, 'r');
        },
        async (calls) => {
          const pBuf1 = readRegularFileCappedBuffer(file, 1024);
          const pBuf2 = readRegularFileCappedBuffer(file, 1024);
          const pBuf3 = readRegularFileCappedBuffer(file, 1024);
          const pStr1 = readRegularFileCapped(file, 1024);
          const pStr2 = readRegularFileCapped(file, 1024);

          gate.resolve();
          const [b1, b2, b3, s1, s2] = await Promise.all([pBuf1, pBuf2, pBuf3, pStr1, pStr2]);

          assert.equal(calls.length, 1, `并发打开次数应严格为 1，实际为 ${calls.length}`);
          assert.notEqual(b1, b2);
          assert.notEqual(b2, b3);
          assert.notEqual(b1, b3);

          // 原地修改 b1，不得影响 b2、b3、s1、s2
          b1.fill(0);
          assert.equal(b2.toString('utf8'), raw);
          assert.equal(b3.toString('utf8'), raw);
          assert.equal(s1, raw);
          assert.equal(s2, raw);
        },
      );
    } finally {
      gate.resolve();
    }
  });
});

test('R03: 合并仅限在途期间且绝不缓存已完成或失败的结果', async () => {
  await withTempDir('r256-rc-r03-', async (dir) => {
    const file = path.join(dir, 'nocache.txt');
    const missing = path.join(dir, 'later.txt');
    await fs.promises.writeFile(file, 'v1', 'utf8');

    await withOpenSpy(null, async (calls) => {
      const r1 = await readRegularFileCapped(file, 1024);
      assert.equal(r1, 'v1');

      await fs.promises.writeFile(file, 'v2-updated', 'utf8');
      const r2 = await readRegularFileCapped(file, 1024);
      assert.equal(r2, 'v2-updated');
      assert.equal(calls.length, 2, '两次顺序读取必须各自重新打开磁盘文件');

      await assert.rejects(() => readRegularFileCapped(missing, 1024), { code: 'ENOENT' });
      await fs.promises.writeFile(missing, 'created-now', 'utf8');
      const r3 = await readRegularFileCapped(missing, 1024);
      assert.equal(r3, 'created-now');
    });
  });
});

test('R04: maxBytes === 0 边界及大上限在途 + 小上限（含 0）复用契约', async () => {
  await withTempDir('r256-rc-r04-', async (dir) => {
    const emptyFile = path.join(dir, 'empty.txt');
    const oneByteFile = path.join(dir, 'one.txt');
    const midFile = path.join(dir, 'mid200.txt');
    const smallFile = path.join(dir, 'small50.txt');
    await fs.promises.writeFile(emptyFile, '', 'utf8');
    await fs.promises.writeFile(oneByteFile, 'x', 'utf8');
    const midBody = 'M'.repeat(200);
    const smallBody = 'S'.repeat(50);
    await fs.promises.writeFile(midFile, midBody, 'utf8');
    await fs.promises.writeFile(smallFile, smallBody, 'utf8');

    // A: maxBytes === 0 独立边界
    assert.equal(await readRegularFileCapped(emptyFile, 0), '');
    const emptyBuf = await readRegularFileCappedBuffer(emptyFile, 0);
    assert.ok(Buffer.isBuffer(emptyBuf));
    assert.equal(emptyBuf.length, 0);
    await assert.rejects(() => readRegularFileCapped(oneByteFile, 0), { code: 'EFBIG' });

    // B: 大上限 1024 在途 + 小上限 100 与 0 复用（200 字节文件）
    const gateMid = deferred();
    try {
      await withOpenSpy(
        async ({ filePath, origOpen }) => {
          await gateMid.promise;
          return await origOpen(filePath, 'r');
        },
        async (calls) => {
          const pBig = readRegularFileCapped(midFile, 1024);
          const pMid = readRegularFileCapped(midFile, 100);
          const pZero = readRegularFileCappedBuffer(midFile, 0);
          gateMid.resolve();

          const [bigRes, midRes, zeroRes] = await Promise.allSettled([pBig, pMid, pZero]);
          assert.equal(calls.length, 1, `大上限在途 + 小上限复用应只打开 1 次，实际为 ${calls.length}`);
          assert.equal(bigRes.status, 'fulfilled');
          assert.equal(bigRes.value, midBody);
          assert.equal(midRes.status, 'rejected');
          assert.equal(midRes.reason?.code, 'EFBIG');
          assert.equal(zeroRes.status, 'rejected');
          assert.equal(zeroRes.reason?.code, 'EFBIG');
        },
      );
    } finally {
      gateMid.resolve();
    }

    // C: 大上限 1024 在途 + 小上限 100 复用（50 字节文件，双方均成功）
    const gateSmall = deferred();
    try {
      await withOpenSpy(
        async ({ filePath, origOpen }) => {
          await gateSmall.promise;
          return await origOpen(filePath, 'r');
        },
        async (calls) => {
          const pBig = readRegularFileCapped(smallFile, 1024);
          const pSmall = readRegularFileCapped(smallFile, 100);
          gateSmall.resolve();

          const [rBig, rSmall] = await Promise.all([pBig, pSmall]);
          assert.equal(calls.length, 1, `未超小上限并发复用应只打开 1 次，实际为 ${calls.length}`);
          assert.equal(rBig, smallBody);
          assert.equal(rSmall, smallBody);
        },
      );
    } finally {
      gateSmall.resolve();
    }
  });
});

test('R05: 小上限在途 EFBIG 后多档大上限一步升限重读（2 次打开）且小上限插队无活锁', async () => {
  await withTempDir('r256-rc-r05-', async (dir) => {
    const file = path.join(dir, 'body800.txt');
    const body = 'A'.repeat(800);
    await fs.promises.writeFile(file, body, 'utf8');

    // A: 100 在途 + 500 & 1000 并发 -> 仅 2 次底层打开（100 EFBIG，直接升至 1000 一步重读）
    const gate1 = deferred();
    try {
      await withOpenSpy(
        async ({ idx, filePath, origOpen }) => {
          if (idx === 0) await gate1.promise;
          return await origOpen(filePath, 'r');
        },
        async (calls) => {
          const p100 = readRegularFileCapped(file, 100);
          const p500 = readRegularFileCapped(file, 500);
          const p1000 = readRegularFileCapped(file, 1000);
          gate1.resolve();

          const [r100, r500, r1000] = await Promise.allSettled([p100, p500, p1000]);
          assert.equal(calls.length, 2, `多档大上限一步升限重读应严格打开 2 次，实际为 ${calls.length}`);
          assert.equal(r100.status, 'rejected');
          assert.equal(r100.reason?.code, 'EFBIG');
          assert.equal(r500.status, 'rejected');
          assert.equal(r500.reason?.code, 'EFBIG');
          assert.equal(r1000.status, 'fulfilled');
          assert.equal(r1000.value, body);
        },
      );
    } finally {
      gate1.resolve();
    }

    // B: 升限期间有小上限持续插队，大上限仍在有限步内成功且不活锁
    const gateFirst = deferred();
    const gateSecond = deferred();
    const extraSmalls = [];
    try {
      await withOpenSpy(
        async ({ idx, filePath, origOpen }) => {
          if (idx === 0) await gateFirst.promise;
          if (idx === 1) {
            // 升限重读进行中插队多个小上限请求
            const ex1 = readRegularFileCapped(file, 50);
            const ex2 = readRegularFileCapped(file, 20);
            ex1.catch(() => {});
            ex2.catch(() => {});
            extraSmalls.push(ex1, ex2);
            await gateSecond.promise;
          }
          return await origOpen(filePath, 'r');
        },
        async (calls) => {
          const pSmall = readRegularFileCapped(file, 100);
          const pLarge = readRegularFileCapped(file, 1000);
          pSmall.catch(() => {});
          pLarge.catch(() => {});
          gateFirst.resolve();
          await sleep(20);
          gateSecond.resolve();

          const [rSmall, rLarge, ...rExtras] = await Promise.allSettled([
            pSmall,
            pLarge,
            ...extraSmalls,
          ]);
          assert.equal(rSmall.status, 'rejected');
          assert.equal(rSmall.reason?.code, 'EFBIG');
          assert.equal(rLarge.status, 'fulfilled');
          assert.equal(rLarge.value, body);
          for (const ex of rExtras) {
            assert.equal(ex.status, 'rejected');
            assert.equal(ex.reason?.code, 'EFBIG');
          }
          assert.ok(calls.length <= 2, `小上限插队不应触发额外重试或活锁，实际打开次数 ${calls.length}`);
        },
      );
    } finally {
      gateFirst.resolve();
      gateSecond.resolve();
    }
  });
});

test('R06: 非法 maxBytes 立即以 TypeError 拒绝，且不参与也不污染同路径合法在途读取', async () => {
  await withTempDir('r256-rc-r06-', async (dir) => {
    const file = path.join(dir, 'valid.txt');
    await fs.promises.writeFile(file, 'safe-content', 'utf8');

    const gate = deferred();
    try {
      await withOpenSpy(
        async ({ filePath, origOpen }) => {
          await gate.promise;
          return await origOpen(filePath, 'r');
        },
        async (calls) => {
          const pValid = readRegularFileCapped(file, 1024);
          const badValues = [-1, 1.5, Number.NaN, '10', undefined, Number.POSITIVE_INFINITY];

          // 在合法读取仍挂起时，所有非法参数必须立刻 reject TypeError（不等待 gate）
          const badResults = await Promise.allSettled(
            badValues.flatMap((bad) => [
              readRegularFileCapped(file, bad),
              readRegularFileCappedBuffer(file, bad),
            ]),
          );
          for (const item of badResults) {
            assert.equal(item.status, 'rejected');
            assert.ok(
              item.reason instanceof TypeError,
              `期望 TypeError，实际为 ${item.reason?.constructor?.name}: ${item.reason?.message}`,
            );
          }
          assert.equal(calls.length, 1, '非法参数不得发起额外底层打开');

          gate.resolve();
          assert.equal(await pValid, 'safe-content');
        },
      );
    } finally {
      gate.resolve();
    }
  });
});

test('R07: 跨语义路径禁碰撞（空串/NUL/尾斜杠/末段点/\\\\?\\ 透传）、根路径归并与非字符串路径输入', async () => {
  await withTempDir('r256-rc-r07-', async (dir) => {
    const file = path.join(dir, 'item.json');
    const payload = '{"ok":true}';
    await fs.promises.writeFile(file, payload, 'utf8');

    // 1. 空串 '' 与 '.' 并发：'' 必须报 ENOENT，'.' 报 ENOTREG + isDirectory: true，绝不互相污染
    const gateEmpty = deferred();
    try {
      await withOpenSpy(
        async ({ filePath, origOpen }) => {
          await gateEmpty.promise;
          return await origOpen(filePath, 'r');
        },
        async () => {
          const pDot = readRegularFileCapped('.', 1024);
          const pEmpty = readRegularFileCapped('', 1024);
          gateEmpty.resolve();
          const [rDot, rEmpty] = await Promise.allSettled([pDot, pEmpty]);
          assert.equal(rDot.status, 'rejected');
          assert.equal(rDot.reason?.code, 'ENOTREG');
          assert.equal(rDot.reason?.isDirectory, true);
          assert.equal(rEmpty.status, 'rejected');
          assert.equal(rEmpty.reason?.code, 'ENOENT');
        },
      );
    } finally {
      gateEmpty.resolve();
    }

    // 2. 含 NUL 字节路径直接透传且不污染合法路径
    const gateNul = deferred();
    try {
      await withOpenSpy(
        async ({ filePath, origOpen }) => {
          if (filePath === file) await gateNul.promise;
          return await origOpen(filePath, 'r');
        },
        async () => {
          const pGood = readRegularFileCapped(file, 1024);
          const pNul = readRegularFileCapped(`${file}\0evil`, 1024);
          gateNul.resolve();
          const [rGood, rNul] = await Promise.allSettled([pGood, pNul]);
          assert.equal(rGood.status, 'fulfilled');
          assert.equal(rGood.value, payload);
          assert.equal(rNul.status, 'rejected');
          assert.equal(rNul.reason?.code, 'ERR_INVALID_ARG_VALUE');
        },
      );
    } finally {
      gateNul.resolve();
    }

    // 3. 非根带尾斜杠与末段 '.' 不得与无尾斜杠文件碰撞；相同带尾斜杠并发仍可合并
    const gateSlash = deferred();
    try {
      await withOpenSpy(
        async ({ filePath, origOpen }) => {
          await gateSlash.promise;
          return await origOpen(filePath, 'r');
        },
        async (calls) => {
          const slashPath = `${file}/`;
          const dotEndPath = `${file}/.`;
          const pNormal = readRegularFileCapped(file, 1024);
          const pSlash1 = readRegularFileCapped(slashPath, 1024);
          const pSlash2 = readRegularFileCapped(slashPath, 1024);
          const pDotEnd = readRegularFileCapped(dotEndPath, 1024);
          gateSlash.resolve();

          const [rNormal, rSlash1, rSlash2, rDotEnd] = await Promise.allSettled([
            pNormal,
            pSlash1,
            pSlash2,
            pDotEnd,
          ]);
          assert.equal(rNormal.status, 'fulfilled');
          assert.equal(rNormal.value, payload);
          assert.equal(rSlash1.status, 'rejected');
          assert.equal(rSlash1.reason?.code, 'ENOTDIR');
          assert.equal(rSlash2.status, 'rejected');
          assert.equal(rSlash2.reason?.code, 'ENOTDIR');
          assert.equal(rDotEnd.status, 'rejected');
          assert.equal(rDotEnd.reason?.code, 'ENOTDIR');

          const slashOpens = calls.filter((c) => c.filePath === slashPath);
          assert.equal(slashOpens.length, 1, `相同带尾斜杠路径并发应合并为 1 次打开，实际为 ${slashOpens.length}`);
        },
      );
    } finally {
      gateSlash.resolve();
    }

    // 4. \\?\ 前缀透传不参与合并
    const gateExt = deferred();
    try {
      await withOpenSpy(
        async ({ filePath, origOpen }) => {
          await gateExt.promise;
          return await origOpen(filePath, 'r');
        },
        async (calls) => {
          const extPath = `\\\\?\\${path.join(dir, 'nonexistent-ext.json')}`;
          const p1 = readRegularFileCapped(extPath, 1024);
          const p2 = readRegularFileCapped(extPath, 1024);
          gateExt.resolve();
          const [r1, r2] = await Promise.allSettled([p1, p2]);
          assert.equal(r1.status, 'rejected');
          assert.equal(r1.reason?.code, 'ENOENT');
          assert.equal(r2.status, 'rejected');
          assert.equal(r2.reason?.code, 'ENOENT');
          assert.equal(calls.length, 2, `\\\\?\\ 前缀不得合并，预期 2 次底层打开，实际为 ${calls.length}`);
        },
      );
    } finally {
      gateExt.resolve();
    }

    // 5. 根路径 '/' 与 '///' 归为同一路径合并，并保留 ENOTREG + isDirectory
    const gateRoot = deferred();
    try {
      await withOpenSpy(
        async ({ filePath, origOpen }) => {
          await gateRoot.promise;
          return await origOpen(filePath, 'r');
        },
        async (calls) => {
          const p1 = readRegularFileCapped('/', 1024);
          const p2 = readRegularFileCapped('///', 1024);
          gateRoot.resolve();
          const [r1, r2] = await Promise.allSettled([p1, p2]);
          assert.equal(r1.status, 'rejected');
          assert.equal(r1.reason?.code, 'ENOTREG');
          assert.equal(r1.reason?.isDirectory, true);
          assert.equal(r2.status, 'rejected');
          assert.equal(r2.reason?.code, 'ENOTREG');
          assert.equal(r2.reason?.isDirectory, true);
          assert.equal(calls.length, 1, `根路径 '/' 与 '///' 应合并为 1 次打开，实际为 ${calls.length}`);
        },
      );
    } finally {
      gateRoot.resolve();
    }

    // 6. 非字符串路径输入（URL 与 Buffer）保持原有读取语义
    assert.equal(await readRegularFileCapped(pathToFileURL(file), 1024), payload);
    assert.equal(await readRegularFileCapped(Buffer.from(file), 1024), payload);
  });
});

test('R08: 既有常量/同步接口与错误码保持，超时弃等在途失败无 UnhandledPromiseRejection', async () => {
  await withTempDir('r256-rc-r08-', async (dir) => {
    const file = path.join(dir, 'sync.txt');
    await fs.promises.writeFile(file, 'hello-sync', 'utf8');

    // 既有常量与同步接口回归
    assert.equal(MCP_JSON_MAX_BYTES, 1048576);
    assert.equal(readRegularFileCappedSync(file, 1024), 'hello-sync');
    assert.throws(() => readRegularFileCappedSync(file, 4), { code: 'EFBIG' });
    assert.throws(
      () => readRegularFileCappedSync(dir, 1024),
      (err) => err?.code === 'ENOTREG' && err?.isDirectory === true,
    );

    // 异步错误码与属性保持
    await assert.rejects(() => readRegularFileCapped(path.join(dir, 'missing.txt'), 1024), {
      code: 'ENOENT',
    });
    await assert.rejects(
      () => readRegularFileCapped(dir, 1024),
      (err) => err?.code === 'ENOTREG' && err?.isDirectory === true,
    );

    // 外层超时放弃等待在途读取，随后底层延迟 reject，不得产生 UnhandledPromiseRejection
    const gate = deferred();
    const { errors } = await withUnhandledRejectionGuard(async () => {
      await withOpenSpy(
        async () => {
          await gate.promise;
          throw Object.assign(new Error('delayed EIO'), { code: 'EIO' });
        },
        async () => {
          const p1 = readRegularFileCapped(file, 100);
          const p2 = readRegularFileCapped(file, 1024);
          // 模拟外层带超时包裹：超时放弃等待并对原句柄挂接静默捕获
          p1.catch(() => {});
          p2.catch(() => {});
          const winner = await Promise.race([
            p1,
            sleep(25).then(() => 'timed-out'),
          ]);
          assert.equal(winner, 'timed-out');

          gate.resolve();
          await sleep(40);
        },
      );
    });
    assert.equal(errors.length, 0, `不应触发 UnhandledPromiseRejection，实际捕获 ${errors.length} 次`);
  });
});
