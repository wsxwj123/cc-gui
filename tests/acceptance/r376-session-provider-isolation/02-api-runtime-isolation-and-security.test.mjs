// r376-session-provider-isolation 黑盒验收（二）：运行时并发隔离、禁重定向、删改失效主动中止与凭据零暴露（T15–T21）
// 严格依据 .devflow/r376-session-provider-isolation-接口.md §3 与 §5，零内部源码导入。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  OFFICIAL_ID,
  assertErrorEnvelope,
  assertNoSecrets,
  assertNoStack,
  extractCreatedProvider,
  startIsolatedServer,
  startMockUpstream,
  waitFor,
} from './helpers/harness.mjs';

const KEY_X = 'sk-r376-rt-upstream-X-SECRET-11111';
const KEY_Y = 'sk-r376-rt-upstream-Y-SECRET-22222';
const KEY_G = 'sk-r376-rt-upstream-G-SECRET-33333';
const KEY_X2 = 'sk-r376-rt-upstream-X2-SECRET-44444';

test('T15 [§3.1/§5.1/§5.2] 双上游真并发分流：会话 A→X、B→Y、未绑定 C→全局 G，零串台', async () => {
  const srv = await startIsolatedServer({ tag: 't15' });
  const upX = await startMockUpstream('UP-X');
  const upY = await startMockUpstream('UP-Y');
  const upG = await startMockUpstream('UP-G');
  try {
    const ws = srv.createWorkspace('t15-ws');
    const sessA = srv.seedSession(ws, { title: 'T15并发A' });
    const sessB = srv.seedSession(ws, { title: 'T15并发B' });
    const sessC = srv.seedSession(ws, { title: 'T15并发C全局' });

    const px = extractCreatedProvider((await srv.createCustomProvider({
      name: 'R376 X', type: 'anthropic', baseURL: upX.baseURL, apiKey: KEY_X, models: ['m-x'], defaultModel: 'm-x',
    })).json)?.id;
    const py = extractCreatedProvider((await srv.createCustomProvider({
      name: 'R376 Y', type: 'anthropic', baseURL: upY.baseURL, apiKey: KEY_Y, models: ['m-y'], defaultModel: 'm-y',
    })).json)?.id;
    const pg = extractCreatedProvider((await srv.createCustomProvider({
      name: 'R376 G', type: 'anthropic', baseURL: upG.baseURL, apiKey: KEY_G, models: ['m-g'], defaultModel: 'm-g',
    })).json)?.id;

    assert.equal((await srv.api('POST', '/api/provider/switch', { id: pg })).status, 200);
    const settingsBefore = fs.readFileSync(srv.settingsPath);

    assert.equal((await srv.api('PUT', `/api/sessions/${sessA.sid}/provider`, { providerId: px })).status, 200);
    assert.equal((await srv.api('PUT', `/api/sessions/${sessB.sid}/provider`, { providerId: py })).status, 200);

    const settingsAfter = fs.readFileSync(srv.settingsPath);
    assert.deepEqual(settingsAfter, settingsBefore, '绑定 A/B 后全局 settings.json 必须逐字节不变');

    upX.clear();
    upY.clear();
    upG.clear();

    const [rA, rB, rC] = await Promise.all([
      srv.api('POST', '/api/chat', { sessionId: sessA.sid, cwd: ws.cwd, prompt: 'R376_CALL_UPSTREAM MSG_FOR_A', permissionMode: 'default', promptSuggestions: false }),
      srv.api('POST', '/api/chat', { sessionId: sessB.sid, cwd: ws.cwd, prompt: 'R376_CALL_UPSTREAM MSG_FOR_B', permissionMode: 'default', promptSuggestions: false }),
      srv.api('POST', '/api/chat', { sessionId: sessC.sid, cwd: ws.cwd, prompt: 'R376_CALL_UPSTREAM MSG_FOR_C', permissionMode: 'default', promptSuggestions: false }),
    ]);
    assert.equal(rA.status, 200, `A 发消息失败: ${rA.text}`);
    assert.equal(rB.status, 200, `B 发消息失败: ${rB.text}`);
    assert.equal(rC.status, 200, `C 发消息失败: ${rC.text}`);

    await Promise.all([
      rA.json?.pid ? srv.readSseTurn(rA.json.pid, 15_000) : null,
      rB.json?.pid ? srv.readSseTurn(rB.json.pid, 15_000) : null,
      rC.json?.pid ? srv.readSseTurn(rC.json.pid, 15_000) : null,
    ]);

    assert.equal(upX.requests.length, 1, `UP-X 应仅收到 1 次请求，实际 ${upX.requests.length}`);
    assert.equal(upY.requests.length, 1, `UP-Y 应仅收到 1 次请求，实际 ${upY.requests.length}`);
    assert.equal(upG.requests.length, 1, `UP-G 应仅收到 1 次请求，实际 ${upG.requests.length}`);

    assert.equal(upX.requests[0].token, KEY_X, 'UP-X 鉴权头必须等于 KEY_X');
    assert.match(upX.requests[0].rawBody, /MSG_FOR_A/, 'UP-X 仅收到会话 A 请求');
    assert.equal(upY.requests[0].token, KEY_Y, 'UP-Y 鉴权头必须等于 KEY_Y');
    assert.match(upY.requests[0].rawBody, /MSG_FOR_B/, 'UP-Y 仅收到会话 B 请求');
    assert.equal(upG.requests[0].token, KEY_G, 'UP-G 鉴权头必须等于 KEY_G');
    assert.match(upG.requests[0].rawBody, /MSG_FOR_C/, 'UP-G 仅收到未绑定会话 C 请求');
  } finally {
    await Promise.all([upX.close(), upY.close(), upG.close()]);
    await srv.stop();
  }
});

test('T16 [§3.1/§5.2] 上游返回 301/302/303/307/308 重定向一律拒绝跟随返 502 且不泄 Location', async () => {
  const srv = await startIsolatedServer({ tag: 't16' });
  const upX = await startMockUpstream('UP-REDIR');
  const upTrap = await startMockUpstream('UP-TRAP');
  try {
    const ws = srv.createWorkspace('t16-ws');
    const sess = srv.seedSession(ws, { title: 'T16重定向拦截' });
    const px = extractCreatedProvider((await srv.createCustomProvider({
      name: 'R376 Redir', type: 'anthropic', baseURL: upX.baseURL, apiKey: KEY_X, models: ['m-r'], defaultModel: 'm-r',
    })).json)?.id;
    assert.equal((await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: px })).status, 200);

    for (const code of [301, 302, 303, 307, 308]) {
      const canary = `r376-secret-canary-${code}`;
      const trapUrl = `${upTrap.baseURL}/steal?canary=${canary}`;
      upTrap.clear();
      upX.setHandler((_req, res) => {
        res.writeHead(code, { Location: trapUrl });
        res.end('');
      });

      const chat = await srv.api('POST', '/api/chat', {
        sessionId: sess.sid,
        cwd: ws.cwd,
        prompt: `R376_CALL_UPSTREAM redir-${code}`,
        permissionMode: 'default',
        promptSuggestions: false,
      });
      assert.equal(chat.status, 200, `触发 ${code} 请求应启动: ${chat.text}`);
      const turn = chat.json?.pid ? await srv.readSseTurn(chat.json.pid, 12_000) : { raw: chat.text };
      const combined = JSON.stringify(turn);
      assert.equal(upTrap.requests.length, 0, `HTTP ${code} 重定向目标严禁收到任何请求`);
      assert.match(combined, /502/, `HTTP ${code} 重定向应被拦截并转译为 502: ${combined.slice(0, 400)}`);
      assertNoSecrets(combined, [canary, trapUrl, KEY_X], `HTTP ${code} 响应`);
    }
  } finally {
    await Promise.all([upX.close(), upTrap.close()]);
    await srv.stop();
  }
});

test('T17 [§3.4/§5.5] 绑定服务商被删除后即失效闭合返 409 SESSION_PROVIDER_UNAVAILABLE 且全局 0 请求', async () => {
  const srv = await startIsolatedServer({ tag: 't17' });
  const upX = await startMockUpstream('UP-X17');
  const upG = await startMockUpstream('UP-G17');
  try {
    const ws = srv.createWorkspace('t17-ws');
    const sess = srv.seedSession(ws, { title: 'T17删除失效' });
    const px = extractCreatedProvider((await srv.createCustomProvider({
      name: 'R376 X17', type: 'anthropic', baseURL: upX.baseURL, apiKey: KEY_X, models: ['m-x'], defaultModel: 'm-x',
    })).json)?.id;
    const pg = extractCreatedProvider((await srv.createCustomProvider({
      name: 'R376 G17', type: 'anthropic', baseURL: upG.baseURL, apiKey: KEY_G, models: ['m-g'], defaultModel: 'm-g',
    })).json)?.id;

    assert.equal((await srv.api('POST', '/api/provider/switch', { id: pg })).status, 200);
    const b0 = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: px });
    assert.equal(b0.status, 200);
    const oldFp = b0.json?.effective?.providerFp;

    // 删除 X
    assert.equal((await srv.api('DELETE', `/api/custom-providers/${px}`)).status, 200);
    upG.clear();

    // 查询状态：available: false，providerFp 保持上次授权指纹
    const q = await srv.api('GET', `/api/sessions/${sess.sid}/provider`);
    assert.equal(q.status, 200);
    assert.equal(q.json?.effective?.available, false);
    assert.equal(q.json?.effective?.providerFp, oldFp, '失效未重授权前 providerFp 须保持上次授权指纹');
    assert.ok(q.json?.effective?.unavailableReason, '失效态须含 unavailableReason');
    assertNoSecrets(q.text, [KEY_X, KEY_G], 'T17 查询失效态');

    // 下一次发消息返回 409 SESSION_PROVIDER_UNAVAILABLE 且全局上游 0 请求
    const send = await srv.api('POST', '/api/chat', {
      sessionId: sess.sid,
      cwd: ws.cwd,
      prompt: 'R376_CALL_UPSTREAM after-delete',
      permissionMode: 'default',
      promptSuggestions: false,
    });
    assertErrorEnvelope(send, 409, 'SESSION_PROVIDER_UNAVAILABLE', '删除绑定服务商后发消息');
    assert.equal(upG.requests.length, 0, '严禁静默改道到全局上游');
  } finally {
    await Promise.all([upX.close(), upG.close()]);
    await srv.stop();
  }
});

test('T18 [§3.4/§5.5] 绑定服务商改密后即失效闭合（全局 0 请求），同 ID 重新授权恢复生效', async () => {
  const srv = await startIsolatedServer({ tag: 't18' });
  const upX = await startMockUpstream('UP-X18');
  const upG = await startMockUpstream('UP-G18');
  try {
    const ws = srv.createWorkspace('t18-ws');
    const sess = srv.seedSession(ws, { title: 'T18改密失效与重授' });
    const px = extractCreatedProvider((await srv.createCustomProvider({
      name: 'R376 X18', type: 'anthropic', baseURL: upX.baseURL, apiKey: KEY_X, models: ['m-x'], defaultModel: 'm-x',
    })).json)?.id;
    const pg = extractCreatedProvider((await srv.createCustomProvider({
      name: 'R376 G18', type: 'anthropic', baseURL: upG.baseURL, apiKey: KEY_G, models: ['m-g'], defaultModel: 'm-g',
    })).json)?.id;
    assert.equal((await srv.api('POST', '/api/provider/switch', { id: pg })).status, 200);
    const b0 = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: px });
    assert.equal(b0.status, 200);
    const fpOld = b0.json?.effective?.providerFp;

    // 修改密钥 → 失效闭合
    assert.equal((await srv.api('PUT', `/api/custom-providers/${px}`, {
      name: 'R376 X18', type: 'anthropic', baseURL: upX.baseURL, apiKey: KEY_X2, models: ['m-x'], defaultModel: 'm-x',
    })).status, 200);
    upG.clear();
    const blocked = await srv.api('POST', '/api/chat', {
      sessionId: sess.sid,
      cwd: ws.cwd,
      prompt: 'R376_CALL_UPSTREAM after-key-change',
      permissionMode: 'default',
      promptSuggestions: false,
    });
    assertErrorEnvelope(blocked, 409, 'SESSION_PROVIDER_UNAVAILABLE', '改密后发消息须被阻断');
    assert.equal(upG.requests.length, 0, '改密失效后严禁改道全局');

    // 同 ID 重新授权绑定 → 恢复并更新指纹，后续请求使用新密钥
    const reAuth = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: px });
    assert.equal(reAuth.status, 200);
    assert.equal(reAuth.json?.effective?.available, true);
    assert.notEqual(reAuth.json?.effective?.providerFp, fpOld, '重新授权后 providerFp 须更新');

    upX.clear();
    const ok2 = await srv.api('POST', '/api/chat', {
      sessionId: sess.sid,
      cwd: ws.cwd,
      prompt: 'R376_CALL_UPSTREAM after-reauth',
      permissionMode: 'default',
      promptSuggestions: false,
    });
    assert.equal(ok2.status, 200);
    if (ok2.json?.pid) await srv.readSseTurn(ok2.json.pid, 12_000);
    assert.equal(upX.requests.length, 1);
    assert.equal(upX.requests[0].token, KEY_X2, '重授后须使用新密钥 KEY_X2');
  } finally {
    await Promise.all([upX.close(), upG.close()]);
    await srv.stop();
  }
});

test('T19 [§3.4/§5.5] 多步回合进行中删改服务商触发主动中止与固定中文提示（无重试风暴）', async () => {
  const srv = await startIsolatedServer({ tag: 't19' });
  const upX = await startMockUpstream('UP-X19');
  try {
    const ws = srv.createWorkspace('t19-ws');
    const sess = srv.seedSession(ws, { title: 'T19运行中删改' });
    const px = extractCreatedProvider((await srv.createCustomProvider({
      name: 'R376 X19', type: 'anthropic', baseURL: upX.baseURL, apiKey: KEY_X, models: ['m-x'], defaultModel: 'm-x',
    })).json)?.id;
    assert.equal((await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: px })).status, 200);

    const marker = 'T19HOLD';
    const readyFile = path.join(srv.ctl, `hold-${marker}.ready`);
    const send = await srv.api('POST', '/api/chat', {
      sessionId: sess.sid,
      cwd: ws.cwd,
      prompt: `R376_HOLD_TURN R376_MARKER=${marker}`,
      permissionMode: 'default',
      promptSuggestions: false,
    });
    assert.equal(send.status, 200, `启动长回合应返 200: ${send.text}`);
    const pid = send.json?.pid;
    assert.ok(pid, '应返回子进程 pid');

    const streamPromise = srv.readSseTurn(pid, 12_000);
    const isReady = await waitFor(() => fs.existsSync(readyFile), 8000, 50);
    assert.ok(isReady, '假 CLI 桩应已进入多步回合保持态');

    const reqCountBefore = upX.requests.length;
    assert.equal((await srv.api('DELETE', `/api/custom-providers/${px}`)).status, 200);

    const turn = await streamPromise;
    const rawText = JSON.stringify(turn);
    assert.match(rawText, /服务商.*(?:变更|删除|不可用|失效)/, `运行中删除服务商应给出中文失效中止说明: ${rawText.slice(0, 500)}`);
    assert.ok(upX.requests.length - reqCountBefore <= 1, `严禁重试风暴，额外请求数=${upX.requests.length - reqCountBefore}`);
  } finally {
    await upX.close();
    await srv.stop();
  }
});

test('T20 [§3.4/§5.4] 全局切第三方不影响已独立绑定会话；无授权态官方绑定严格按 409 错误码闭合', async () => {
  const srv = await startIsolatedServer({ tag: 't20' });
  const upX = await startMockUpstream('UP-X20');
  const upY = await startMockUpstream('UP-Y20');
  try {
    const ws = srv.createWorkspace('t20-ws');
    const sess = srv.seedSession(ws, { title: 'T20全局切换不影响' });
    const px = extractCreatedProvider((await srv.createCustomProvider({
      name: 'R376 X20', type: 'anthropic', baseURL: upX.baseURL, apiKey: KEY_X, models: ['m-x'], defaultModel: 'm-x',
    })).json)?.id;
    const py = extractCreatedProvider((await srv.createCustomProvider({
      name: 'R376 Y20', type: 'anthropic', baseURL: upY.baseURL, apiKey: KEY_Y, models: ['m-y'], defaultModel: 'm-y',
    })).json)?.id;

    assert.equal((await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: px })).status, 200);
    // 切换全局到 Y，会话 A 仍须命中 X 且 available 为 true
    assert.equal((await srv.api('POST', '/api/provider/switch', { id: py })).status, 200);
    const q = await srv.api('GET', `/api/sessions/${sess.sid}/provider`);
    assert.equal(q.status, 200);
    assert.equal(q.json?.mode, 'session');
    assert.equal(q.json?.effective?.providerId, px);
    assert.equal(q.json?.effective?.available, true);

    upX.clear();
    upY.clear();
    const send = await srv.api('POST', '/api/chat', {
      sessionId: sess.sid,
      cwd: ws.cwd,
      prompt: 'R376_CALL_UPSTREAM still-x',
      permissionMode: 'default',
      promptSuggestions: false,
    });
    assert.equal(send.status, 200);
    if (send.json?.pid) await srv.readSseTurn(send.json.pid, 12_000);
    assert.equal(upX.requests.length, 1, '全局切换后独立绑定会话仍须命中 UP-X');
    assert.equal(upY.requests.length, 0, '全局切换后独立绑定会话严禁误打 UP-Y');

    // 全局第三方下尝试绑定官方 → OFFICIAL_ISOLATION_UNSUPPORTED
    const offBind = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: OFFICIAL_ID });
    assertErrorEnvelope(offBind, 409, 'OFFICIAL_ISOLATION_UNSUPPORTED', '全局第三方切官方');
  } finally {
    await Promise.all([upX.close(), upY.close()]);
    await srv.stop();
  }
});

test('T21 [§3.6/§5.9] 全链路凭据零暴露（API 响应、日志、请求追踪、CLI 参数、会话历史）', async () => {
  const srv = await startIsolatedServer({ tag: 't21' });
  const upX = await startMockUpstream('UP-X21');
  try {
    const ws = srv.createWorkspace('t21-ws');
    const sess = srv.seedSession(ws, { title: 'T21零凭据泄露' });
    const px = extractCreatedProvider((await srv.createCustomProvider({
      name: 'R376 Sec21', type: 'anthropic', baseURL: upX.baseURL, apiKey: KEY_X, models: ['m-x'], defaultModel: 'm-x',
    })).json)?.id;

    const putRes = await srv.api('PUT', `/api/sessions/${sess.sid}/provider`, { providerId: px });
    assert.equal(putRes.status, 200);
    const getRes = await srv.api('GET', `/api/sessions/${sess.sid}/provider`);
    assert.equal(getRes.status, 200);
    const chatRes = await srv.api('POST', '/api/chat', {
      sessionId: sess.sid,
      cwd: ws.cwd,
      prompt: 'R376_CALL_UPSTREAM sec-audit',
      permissionMode: 'default',
      promptSuggestions: false,
    });
    assert.equal(chatRes.status, 200);
    const turn = chatRes.json?.pid ? await srv.readSseTurn(chatRes.json.pid, 12_000) : {};

    const traces = await srv.api('GET', '/api/diagnostics/request-traces');
    const msgs = await srv.api('GET', `/api/sessions/${encodeURIComponent(sess.sid)}/messages?projectHash=${encodeURIComponent(ws.hash)}`);
    const cliLogs = srv.readCliLogs();
    const serverLogs = srv.readLogs();

    assertNoSecrets(putRes.text, [KEY_X], 'PUT 响应');
    assertNoSecrets(getRes.text, [KEY_X], 'GET 响应');
    assertNoSecrets(turn, [KEY_X], 'SSE 回合流');
    assertNoSecrets(traces.text, [KEY_X], '请求追踪');
    assertNoSecrets(msgs.text, [KEY_X], '会话历史');
    assertNoSecrets(JSON.stringify(cliLogs), [KEY_X], '子进程启动参数与事件');
    assertNoSecrets(serverLogs, [KEY_X], '后端日志');
    assertNoStack(putRes.text, 'PUT 响应');
    assertNoStack(getRes.text, 'GET 响应');
  } finally {
    await upX.close();
    await srv.stop();
  }
});
