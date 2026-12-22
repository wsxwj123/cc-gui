#!/usr/bin/env node
// r275: restartGuiApp 前置 _ccStartPending 启动在途竞态强阻断、被动 attach 断流退避不锁死重启、
// _restartInFlight 并发防重入锁、过期 ccRunning 对账清理与 silentDialog 行为单测。
// Run: node tests/unit/check-r275-update-store.mjs
import assert from 'node:assert/strict';
import {
  useUpdateStore,
  setUpdateStoreAdapters,
  startCcUpdate,
  reconcileCcUpdate,
  restartGuiApp,
  syncPollResults,
} from '../../client/src/stores/updateStore.js';

function makeControlledNdjsonResponse() {
  let controller;
  const body = new ReadableStream({
    start(c) { controller = c; },
  });
  const enc = new TextEncoder();
  return {
    response: new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson' },
    }),
    push(obj) { controller.enqueue(enc.encode(JSON.stringify(obj) + '\n')); },
    close() { controller.close(); },
  };
}

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    console.error(`  ✗ ${name}\n    ${e.message}`);
  }
}

await check('1. startCcUpdate 发出 /api/claude-update/stream 尚在途时（_ccStartPending=true），即使 /status 返 running:false 也必须强阻断重启', async () => {
  useUpdateStore.getState().resetForTests();
  let statusCalls = 0;
  let restartCalls = 0;
  let confirmCalls = 0;
  let releaseStreamFetch;
  const stream = makeControlledNdjsonResponse();

  setUpdateStoreAdapters({
    reconnectBackoffMs: 0,
    confirmDialog: async () => { confirmCalls += 1; return true; },
    invokeTauri: async (cmd) => { if (cmd === 'restart_app') restartCalls += 1; },
    fetch: async (url) => {
      if (url === '/api/claude-update/stream') {
        return new Promise((resolve) => {
          releaseStreamFetch = () => resolve(stream.response);
        });
      }
      if (url === '/api/claude-update/status') {
        statusCalls += 1;
        return new Response(JSON.stringify({ status: 'idle', running: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  syncPollResults({
    ccData: {
      currentVersion: '2.1.300',
      latestVersion: '9.9.9',
      hasUpdate: true,
      installed: true,
      method: 'native',
      updateCommand: 'claude upgrade',
      crossChannel: false,
    },
  });

  const startP = startCcUpdate();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(confirmCalls, 1, 'startCcUpdate 应先经确认框');
  assert.equal(useUpdateStore.getState().ccRunning, true);

  // POST /api/claude-update/stream 尚未返回响应（_ccStartPending 为真）：即使 /status 返 running:false 也必须阻断
  const okSilent = await restartGuiApp({ silentDialog: true });
  assert.equal(okSilent, false, '主动启动在途时必须拦截重启');
  assert.equal(restartCalls, 0, '绝不得调用 restart_app');
  assert.equal(statusCalls, 0, '命中 _ccStartPending 前置守卫时无需再问 /status');
  assert.equal(confirmCalls, 1, 'silentDialog=true 不再额外弹框');
  assert.equal(useUpdateStore.getState().ccRunning, true, '不得误清启动在途期间的 ccRunning');
  assert.match(useUpdateStore.getState().lastRestartBlockReason, /Claude Code 正在更新中/);

  // 放行流响应并结束，确认状态恢复干净
  releaseStreamFetch();
  stream.push({ type: 'done', code: 0, error: '' });
  stream.close();
  await startP;
  assert.equal(useUpdateStore.getState().ccRunning, false);
});

await check('2. reconcileCcUpdate 触发被动 attach 断流退避期间，一旦 /status 转为 running:false，restartGuiApp 正确放行重启', async () => {
  useUpdateStore.getState().resetForTests();
  let serverRunning = true;
  let attachCalls = 0;
  let restartCalls = 0;
  let releaseBackoffSleep;

  setUpdateStoreAdapters({
    reconnectBackoffMs: 500,
    sleep: async () => new Promise((resolve) => { releaseBackoffSleep = resolve; }),
    confirmDialog: async () => true,
    invokeTauri: async (cmd) => { if (cmd === 'restart_app') restartCalls += 1; },
    fetch: async (url) => {
      if (url === '/api/claude-update/status') {
        return new Response(JSON.stringify({
          status: serverRunning ? 'running' : 'idle',
          running: serverRunning,
          log: [],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/claude-update/attach') {
        attachCalls += 1;
        // 首次 attach 抛出网络错误，迫使被动续看进入 sleep 退避（此时 _ccStreamInFlight 仍为 true）
        if (attachCalls === 1) throw new Error('attach connection reset');
        return new Response(JSON.stringify({ type: 'done', code: 0, error: '' }) + '\n', {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' },
        });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  // 触发被动续看，使其停留在 attach 断流后的退避 sleep 期间
  const recP = reconcileCcUpdate();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(attachCalls, 1, '应已触发首次被动 attach');
  assert.equal(typeof releaseBackoffSleep, 'function', '被动 attach 断流后应处于退避 sleep 状态');
  assert.equal(useUpdateStore.getState().ccRunning, true, '被动 attach 退避期间 ccRunning 为 true');

  // 此时服务端更新已完成并切为空闲
  serverRunning = false;
  const okAfterIdle = await restartGuiApp({ silentDialog: true });
  assert.equal(okAfterIdle, true, '服务端已明确 running:false 时，被动 attach 退避不得锁死重启');
  assert.equal(restartCalls, 1, '应正常调用 1 次 invokeTauri(restart_app)');

  // 释放后台退避定时器让被动续看优雅结束
  releaseBackoffSleep();
  await recP;
});

await check('3. _restartInFlight 防重入锁拦截双击并发 restartGuiApp，仅触发 1 次 restart_app', async () => {
  useUpdateStore.getState().resetForTests();
  let statusCalls = 0;
  let restartCalls = 0;
  let releaseStatus;

  setUpdateStoreAdapters({
    reconnectBackoffMs: 0,
    confirmDialog: async () => true,
    invokeTauri: async (cmd) => { if (cmd === 'restart_app') restartCalls += 1; },
    fetch: async (url) => {
      if (url === '/api/claude-update/status') {
        statusCalls += 1;
        return new Promise((resolve) => {
          releaseStatus = () => resolve(new Response(JSON.stringify({ status: 'idle', running: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }));
        });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const p1 = restartGuiApp({ silentDialog: true });
  const p2 = restartGuiApp({ silentDialog: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(statusCalls, 1, '并发重入不得发第二次 /status 请求');
  releaseStatus();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, true, '首次请求成功放行重启');
  assert.equal(r2, false, '重入请求直接返回 false');
  assert.equal(restartCalls, 1, '全过程仅允许调用 1 次 invokeTauri(restart_app)');

  // 锁在 finally 释放后，后续正常调用可再次执行
  const p3 = restartGuiApp({ silentDialog: true });
  await new Promise((r) => setTimeout(r, 10));
  releaseStatus();
  assert.equal(await p3, true, 'finally 释放锁后允许再次调用');
  assert.equal(restartCalls, 2);
});

await check('4. 非启动在途但内存残留过期 ccRunning:true 时，服务端明确 running:false 应同步清理并放行重启', async () => {
  useUpdateStore.getState().resetForTests();
  let restartCalls = 0;
  useUpdateStore.setState({ ccRunning: true, ccBusy: true });

  setUpdateStoreAdapters({
    reconnectBackoffMs: 0,
    confirmDialog: async () => true,
    invokeTauri: async (cmd) => { if (cmd === 'restart_app') restartCalls += 1; },
    fetch: async (url) => {
      if (url === '/api/claude-update/status') {
        return new Response(JSON.stringify({ status: 'idle', running: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  const ok = await restartGuiApp({ silentDialog: true });
  assert.equal(ok, true, '服务端确认空闲后应放行重启');
  assert.equal(restartCalls, 1);
  assert.equal(useUpdateStore.getState().ccRunning, false, '应清理过期残留 ccRunning');
  assert.equal(useUpdateStore.getState().ccBusy, false, '应清理过期残留 ccBusy');
});

setUpdateStoreAdapters(null);
useUpdateStore.getState().resetForTests();

console.log(`\ncheck-r275-update-store: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
