#!/usr/bin/env node
// r275: restartGuiApp 前置 _ccStreamInFlight 竞态强阻断、_restartInFlight 并发防重入锁、
// 过期 ccRunning 对账清理与 silentDialog 行为单测。
// Run: node tests/unit/check-r275-update-store.mjs
import assert from 'node:assert/strict';
import {
  useUpdateStore,
  setUpdateStoreAdapters,
  doUpdateStream,
  restartGuiApp,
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

await check('1. _ccStreamInFlight 在途时前置强阻断重启（即使服务端尚未落盘仍返 running:false）', async () => {
  useUpdateStore.getState().resetForTests();
  let statusCalls = 0;
  let restartCalls = 0;
  let confirmCalls = 0;
  const stream = makeControlledNdjsonResponse();

  setUpdateStoreAdapters({
    reconnectBackoffMs: 0,
    confirmDialog: async () => { confirmCalls += 1; return true; },
    invokeTauri: async (cmd) => { if (cmd === 'restart_app') restartCalls += 1; },
    fetch: async (url) => {
      if (url === '/api/claude-update/stream') return stream.response;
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

  const streamP = doUpdateStream();
  stream.push({ type: 'start', command: 'claude upgrade' });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(useUpdateStore.getState().ccRunning, true);
  // 即使服务端 mock 返回 running:false，只要前端流在途，也必须前置强阻断且不清理 ccRunning
  const okSilent = await restartGuiApp({ silentDialog: true });
  assert.equal(okSilent, false, '流在途时必须拦截重启');
  assert.equal(restartCalls, 0, '绝不得调用 restart_app');
  assert.equal(statusCalls, 0, '前置命中 _ccStreamInFlight 时无需再问 /status');
  assert.equal(confirmCalls, 0, 'silentDialog=true 不弹模态框');
  assert.equal(useUpdateStore.getState().ccRunning, true, '不得误清活跃流期间的 ccRunning');
  assert.match(useUpdateStore.getState().lastRestartBlockReason, /Claude Code 正在更新中/);

  stream.push({ type: 'done', code: 0, error: '' });
  stream.close();
  await streamP;
});

await check('2. _restartInFlight 防重入锁拦截双击并发 restartGuiApp，仅触发 1 次 restart_app', async () => {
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

await check('3. 非流在途但内存残留过期 ccRunning:true 时，服务端明确 running:false 应同步清理并放行重启', async () => {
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
