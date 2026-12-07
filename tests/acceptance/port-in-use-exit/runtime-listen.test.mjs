// B4-B6:端口空闲正常启动;运行中切换监听地址(失败回退 / 成功)
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  freePort, placeholder, startBackend, stopBackend, removeHomes, readCrashLines, crashHas,
  waitFor, sleep, httpStatus, postJson, pollHealth,
} from './harness.mjs';

after(() => removeHomes());

const alive = (b) => !b.done && b.child.exitCode === null && b.child.signalCode === null;

test('B4 端口空闲时正常启动:出现 server READY、health 返回 200、3 秒内不退出', { timeout: 30000 }, async () => {
  const port = await freePort();
  let b;
  try {
    b = startBackend({ host: '127.0.0.1', port });
    assert.equal(await b.waitReady(15000), true, `应出现 server READY,实际输出:${b.all()}`);
    assert.equal(await httpStatus(`http://127.0.0.1:${port}/api/health`), 200);
    await sleep(3000);
    assert.equal(alive(b), true, `启动后 3 秒内进程不应退出,exit=${JSON.stringify(b.exit)}`);
  } finally {
    await stopBackend(b);
  }
});

test('B5 运行中切换监听地址且新地址被占:回退到原地址继续服务', { timeout: 30000 }, async (t) => {
  const port = await freePort();
  let b; let ph;
  try {
    b = startBackend({ host: '127.0.0.1', port, tauri: true });
    assert.equal(await b.waitReady(15000), true, `应出现 server READY,实际输出:${b.all()}`);
    try {
      ph = await placeholder('0.0.0.0', port);
    } catch (e) {
      t.skip(`本平台在 127.0.0.1:${port} 已被监听时无法再占位 0.0.0.0:${port}(${e.code || e.message}),构造不出该场景`);
      return;
    }
    const net = await postJson(`http://127.0.0.1:${port}/api/network`, { host: '0.0.0.0', port, password: 'abcdef12' });
    assert.equal(net.status, 200, 'POST /api/network 应返回 200');
    const rs = await postJson(`http://127.0.0.1:${port}/api/restart`, {});
    assert.equal(rs.status, 200, 'POST /api/restart 应返回 200');
    assert.equal(rs.json?.relistening, true, `restart 响应的 relistening 应为 true,实际 ${JSON.stringify(rs.json)}`);
    // 先后顺序:restart 返回时切换尚未发生(原地址仍在服务),health 与进程状态必须在切换日志之后判
    // ① restart 返回后 10 秒内,日志先后出现两行切换日志(两行都出现才进入后续判定)
    await waitFor(() => b.all().includes('relisten to 0.0.0.0 failed') && b.all().includes('reverting to 127.0.0.1'), 10000);
    assert.ok(b.all().includes('relisten to 0.0.0.0 failed'), `10 秒内日志应含 "relisten to 0.0.0.0 failed",实际:${b.all()}`);
    assert.ok(b.all().includes('reverting to 127.0.0.1'), `10 秒内日志应含 "reverting to 127.0.0.1",实际:${b.all()}`);
    // ② 两行都出现之后,5 秒内原地址 health 返回 200(连接被拒 / 被重置继续重试)
    assert.equal(await pollHealth(port, 5000), 200, '切换失败日志出现后 5 秒内原地址 127.0.0.1 应恢复服务(health 200)');
    // ③ 拿到 200 之后进程仍在运行
    assert.equal(alive(b), true, `进程应仍在运行,exit=${JSON.stringify(b.exit)}`);
    // ④ 日志不含 [uncaughtException];crash.log 有 stack 含 EADDRINUSE 的行
    assert.ok(!b.all().includes('[uncaughtException]'), '日志不应出现 [uncaughtException]');
    await waitFor(() => crashHas(readCrashLines(b.home), 'EADDRINUSE'), 3000);
    const rows = readCrashLines(b.home);
    assert.ok(crashHas(rows, 'EADDRINUSE'), `crash.log 应有 stack 含 EADDRINUSE 的 JSON 行,实际:${JSON.stringify(rows)}`);
  } finally {
    await stopBackend(b);
    if (ph) await ph.close();
  }
});

test('B6 运行中切换监听地址成功:日志出现 relistened 且 health 200、进程仍在', { timeout: 30000 }, async () => {
  const port = await freePort();
  let b;
  try {
    b = startBackend({ host: '127.0.0.1', port, tauri: true });
    assert.equal(await b.waitReady(15000), true, `应出现 server READY,实际输出:${b.all()}`);
    const net = await postJson(`http://127.0.0.1:${port}/api/network`, { host: '127.0.0.1', port });
    assert.equal(net.status, 200, 'POST /api/network 应返回 200');
    const rs = await postJson(`http://127.0.0.1:${port}/api/restart`, {});
    assert.equal(rs.status, 200, 'POST /api/restart 应返回 200');
    assert.equal(rs.json?.relistening, true, `restart 响应的 relistening 应为 true,实际 ${JSON.stringify(rs.json)}`);
    const seen = await waitFor(() => b.all().includes(`relistened on 127.0.0.1:${port}`), 10000);
    assert.equal(seen, true, `10 秒内日志应出现 "relistened on 127.0.0.1:${port}",实际:${b.all()}`);
    assert.equal(await httpStatus(`http://127.0.0.1:${port}/api/health`), 200);
    assert.equal(alive(b), true, `进程应仍在运行,exit=${JSON.stringify(b.exit)}`);
  } finally {
    await stopBackend(b);
  }
});
