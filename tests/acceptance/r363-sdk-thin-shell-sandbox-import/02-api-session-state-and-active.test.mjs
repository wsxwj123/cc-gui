// r363-sdk-thin-shell-sandbox-import 后端 API / WS 契约黑盒测试（二）：T05–T06
// 覆盖：§1.2 第 3 节（GET /api/agents/active sdkSessionState、/ws session-state 推送与进程退出自动复位 idle）及 B09 / B11
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  sleep,
  startIsolatedServer,
  waitFor,
} from './helpers/harness.mjs';

test('T05 [B09/B11] GET /api/agents/active 透出 sdkSessionState 与 /ws session-state 全生命周期推送（running → requires_action → idle）', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const srv = await startIsolatedServer({ tag: 'api-t05-session-state' });
  let ws = null;
  let chat = null;
  try {
    const proj = srv.createWorkspace('r363-t05-state');
    const sess = srv.seedSession(proj, { title: 'T05会话状态生命周期' });

    srv.writeScript('t05-lifecycle', {
      steps: [
        { sessionState: 'running' },
        { touchFile: 't05-running.flag' },
        { waitFile: 't05-go-req.flag', timeoutMs: 25_000 },
        { sessionState: 'requires_action' },
        { touchFile: 't05-req.flag' },
        { waitFile: 't05-go-idle.flag', timeoutMs: 25_000 },
        { sessionState: 'idle' },
        { touchFile: 't05-idle.flag' },
        { waitFile: 't05-finish.flag', timeoutMs: 25_000 },
        { say: 'T05_STATE_CYCLE_OK' },
      ],
    });

    ws = await srv.connectWs();
    await sleep(100);
    ws.clear();

    chat = await srv.startChat({ sessionId: sess.sid, cwd: proj.cwd, prompt: '执行 R363_SCRIPT:t05-lifecycle' });
    assert.ok(await waitFor(() => srv.hasCtl('t05-running.flag'), 15_000), '假 CLI 须发出 running 状态');

    // 1) running 态：校验 WS 推送与 /api/agents/active sdkSessionState
    const evRun = await ws.waitForMessage(
      (m) => m?.type === 'session-state' && m?.sessionId === sess.sid && m?.state === 'running',
      8_000,
    );
    assert.equal(evRun.projectHash, proj.hash, 'session-state(running) 须携带精确 projectHash');

    const activeRun = await waitFor(async () => {
      const r = await srv.api('GET', '/api/agents/active');
      const hit = (r.json?.agents || []).find((a) => a.sessionId === sess.sid);
      return hit?.sdkSessionState === 'running' ? hit : null;
    }, 8_000);
    assert.ok(activeRun, 'GET /api/agents/active 活跃条目须透出 sdkSessionState === "running"');

    // 2) requires_action 态
    srv.touchCtl('t05-go-req.flag');
    assert.ok(await waitFor(() => srv.hasCtl('t05-req.flag'), 10_000));
    const evReq = await ws.waitForMessage(
      (m) => m?.type === 'session-state' && m?.sessionId === sess.sid && m?.state === 'requires_action',
      8_000,
    );
    assert.equal(evReq.projectHash, proj.hash, 'session-state(requires_action) 须携带精确 projectHash');

    const activeReq = await waitFor(async () => {
      const r = await srv.api('GET', '/api/agents/active');
      const hit = (r.json?.agents || []).find((a) => a.sessionId === sess.sid);
      return hit?.sdkSessionState === 'requires_action' ? hit : null;
    }, 8_000);
    assert.ok(activeReq, 'GET /api/agents/active 活跃条目须透出 sdkSessionState === "requires_action"');

    // 3) idle 态
    srv.touchCtl('t05-go-idle.flag');
    assert.ok(await waitFor(() => srv.hasCtl('t05-idle.flag'), 10_000));
    const evIdle = await ws.waitForMessage(
      (m) => m?.type === 'session-state' && m?.sessionId === sess.sid && m?.state === 'idle',
      8_000,
    );
    assert.equal(evIdle.projectHash, proj.hash, 'session-state(idle) 须携带精确 projectHash');

    const activeIdle = await waitFor(async () => {
      const r = await srv.api('GET', '/api/agents/active');
      const hit = (r.json?.agents || []).find((a) => a.sessionId === sess.sid);
      return hit?.sdkSessionState === 'idle' ? hit : null;
    }, 8_000);
    assert.ok(activeIdle, 'GET /api/agents/active 活跃条目须透出 sdkSessionState === "idle"');

    srv.touchCtl('t05-finish.flag');
    await chat.sse.donePromise;
  } finally {
    chat?.sse.close();
    ws?.terminate();
    await srv.stop();
  }
});

test('T06 [B11] 会话进程强停与异常崩溃退出自动补发 session-state: idle 并清理活跃条目', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const srv = await startIsolatedServer({ tag: 'api-t06-exit-reset-idle' });
  let ws = null;
  let chatStop = null;
  let chatCrash = null;
  try {
    const proj = srv.createWorkspace('r363-t06-exit');
    const sStop = srv.seedSession(proj, { title: 'T06强停自动复位会话' });
    const sCrash = srv.seedSession(proj, { title: 'T06崩溃自动复位会话' });

    srv.writeScript('t06-hold-req', {
      steps: [
        { sessionState: 'requires_action' },
        { touchFile: 't06-stop-req.flag' },
        { waitFile: 't06-stop-never.flag', timeoutMs: 30_000 },
      ],
    });
    srv.writeScript('t06-crash-req', {
      steps: [
        { sessionState: 'requires_action' },
        { touchFile: 't06-crash-req.flag' },
        { waitFile: 't06-trigger-crash.flag', timeoutMs: 25_000 },
        { crashExit: { code: 1, delayMs: 50 } },
      ],
    });

    ws = await srv.connectWs();
    await sleep(100);

    // 场景 A：待审批运行中进程经 /api/chat/:pid/stop 强停退出 -> 服务端自动补发 idle
    ws.clear();
    chatStop = await srv.startChat({ sessionId: sStop.sid, cwd: proj.cwd, prompt: '启动 R363_SCRIPT:t06-hold-req' });
    assert.ok(await waitFor(() => srv.hasCtl('t06-stop-req.flag'), 15_000));
    await ws.waitForMessage((m) => m?.type === 'session-state' && m?.sessionId === sStop.sid && m?.state === 'requires_action', 8_000);

    ws.clear();
    const stopRes = await srv.api('POST', `/api/chat/${encodeURIComponent(String(chatStop.pid))}/stop`, { hard: true, allTasks: true });
    assert.equal(stopRes.status, 200, `强停接口须返 200: ${stopRes.text}`);

    const idleAfterStop = await ws.waitForMessage(
      (m) => m?.type === 'session-state' && m?.sessionId === sStop.sid && m?.state === 'idle',
      10_000,
    );
    assert.equal(idleAfterStop.state, 'idle', '强停退出后服务端必须自动补发 session-state: idle');
    const isSessionInactive = (r, sid) => (
      r.status === 200
      && Array.isArray(r.json?.agents)
      && r.json.agents
        .filter((a) => a.sessionId === sid)
        .every((a) => (
          a.stoppable === false
          && a.sdkSessionState === 'idle'
          && (a.status === 'done' || a.status === 'error')
        ))
    );

    const clearedStop = await waitFor(async () => {
      const r = await srv.api('GET', '/api/agents/active');
      return isSessionInactive(r, sStop.sid);
    }, 8_000);
    assert.equal(clearedStop, true, '强停退出后活跃列表不得存在该会话的运行/待审批活跃条目（若留存须 stoppable=false、status=done|error 且 sdkSessionState=idle）');

    // 场景 B：待审批底层进程未发 idle 直接以退出码 1 异常崩溃 -> 服务端自检自动补发 idle
    ws.clear();
    chatCrash = await srv.startChat({ sessionId: sCrash.sid, cwd: proj.cwd, prompt: '启动 R363_SCRIPT:t06-crash-req' });
    assert.ok(await waitFor(() => srv.hasCtl('t06-crash-req.flag'), 15_000));
    await ws.waitForMessage((m) => m?.type === 'session-state' && m?.sessionId === sCrash.sid && m?.state === 'requires_action', 8_000);

    ws.clear();
    srv.touchCtl('t06-trigger-crash.flag');

    const idleAfterCrash = await ws.waitForMessage(
      (m) => m?.type === 'session-state' && m?.sessionId === sCrash.sid && m?.state === 'idle',
      10_000,
    );
    assert.equal(idleAfterCrash.state, 'idle', '进程异常崩溃退出且无同会话活进程时服务端必须自动补发 session-state: idle');
    const clearedCrash = await waitFor(async () => {
      const r = await srv.api('GET', '/api/agents/active');
      return isSessionInactive(r, sCrash.sid);
    }, 8_000);
    assert.equal(clearedCrash, true, '进程异常崩溃后活跃列表不得残留运行/待审批幽灵条目（若留存须 stoppable=false、status=done|error 且 sdkSessionState=idle）');
  } finally {
    chatStop?.sse.close();
    chatCrash?.sse.close();
    ws?.terminate();
    await srv.stop();
  }
});
