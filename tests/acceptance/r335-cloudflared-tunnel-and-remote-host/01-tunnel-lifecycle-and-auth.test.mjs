// r335 纯黑盒验收（一）：公网加密隧道生命周期、强口令门禁、时长、命名配置与会话审计（T01–T07）
// 依据：.devflow/r335-cloudflared-tunnel-and-remote-host-接口.md（§1.4, §1.5, §2, S1, S2, S7–S10, S19）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  startIsolatedServer,
  httpRaw,
  tunnelHeaders,
  tunnelLogin,
  openWs,
  assertNoStoreJson,
  assertNoSecretWindows,
  assertPidsExited,
  setStrongTunnelPassword,
  waitFor,
  sleep,
} from './lib.mjs';

const srv = await startIsolatedServer({ tag: 't01-t07' });

after(async () => {
  await srv.stop();
});

const AUDIT_EVENTS = new Set([
  'login_ok', 'login_fail', 'login_rate_limited', 'local_only_blocked',
  'scope_restricted', 'session_revoked', 'logout', 'tunnel_started',
  'tunnel_stopped', 'tunnel_emergency_stopped', 'tunnel_expired', 'tunnel_exited',
]);

async function ensureStopped(instance = srv) {
  await instance.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
  instance.setFakeCfState({ mode: 'quick-ok' });
}

test('T01 [隧道·初始状态与强口令硬门禁] 状态结构、请求体规范 415/413/400、弱口令全拒与随机强口令（S1/S2）', async () => {
  await ensureStopped();
  srv.clearFakeCfCalls();

  // 1) 初始状态与响应头不变式
  const st = await srv.api('GET', '/api/tunnel/status');
  assert.equal(st.status, 200, `GET /api/tunnel/status 应返 200，实际 ${st.status}: ${st.text}`);
  assertNoStoreJson(st, 'GET /api/tunnel/status');
  assert.equal(st.json?.ok, true);
  assert.deepEqual(
    Object.keys(st.json?.binary || {}).sort(),
    ['available', 'bundled', 'source', 'version'],
    'binary 仅允许含 available/bundled/source/version 4 键，绝不可泄露文件路径',
  );
  assert.equal(st.json.binary.available, true);
  assert.ok(['bundled', 'system'].includes(st.json.binary.source), `非法 binary.source: ${st.json.binary.source}`);
  assert.equal(st.json.state, 'stopped');
  assert.equal(st.json.mode, null);
  assert.equal(st.json.accessProfile, 'lan-parity');
  assert.equal(st.json.publicUrl, null);
  assert.equal(st.json.hostname, null);
  assert.equal(st.json.durationMinutes, 240);
  assert.equal(st.json.authGate?.readyForTunnel, false, '未设强口令时 readyForTunnel 必为 false');
  assert.equal('token' in (st.json.namedConfig || {}), false, 'namedConfig 绝不返回明文 token 键');

  // 2) 未设强口令启动隧道 → 409 TUNNEL_STRONG_PASSWORD_REQUIRED，绝不拉起进程
  const startNoPwd = await srv.api('POST', '/api/tunnel/start');
  assert.equal(startNoPwd.status, 409, `未设口令启动应返 409，实际 ${startNoPwd.status}: ${startNoPwd.text}`);
  assertNoStoreJson(startNoPwd, 'start 未设口令');
  assert.equal(startNoPwd.json?.code, 'TUNNEL_STRONG_PASSWORD_REQUIRED');
  assert.equal(srv.readFakeCfCalls().length, 0, '被强口令门禁拦截时绝不得拉起 cloudflared 进程');

  // 3) §1.5 写操作通用规范：415 / 413 / 400
  const wrongCt = await httpRaw(srv.port, {
    method: 'POST',
    path: '/api/tunnel/password',
    headers: { 'Content-Type': 'text/plain' },
    body: '{"generateRandom":true}',
  });
  assert.equal(wrongCt.status, 415);
  assert.equal(wrongCt.json?.code, 'TUNNEL_UNSUPPORTED_MEDIA_TYPE');

  const tooBig = await httpRaw(srv.port, {
    method: 'POST',
    path: '/api/tunnel/password',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: `Aa1!${'x'.repeat(17_000)}` }),
  });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.json?.code, 'TUNNEL_PAYLOAD_TOO_LARGE');

  for (const rawBad of ['{broken', 'null', '[]', '"str"', '123']) {
    const r = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/tunnel/password',
      headers: { 'Content-Type': 'application/json' },
      body: rawBad,
    });
    assert.equal(r.status, 400, `非法请求体 ${rawBad} 应返 400，实际 ${r.status}`);
    assert.equal(r.json?.code, 'TUNNEL_INVALID_INPUT');
  }

  // 4) POST /api/tunnel/password 字段白名单与互斥校验
  const invalidPayloads = [
    { password: 'Valid!Password99', generateRandom: true },
    {},
    { generateRandom: false },
    { generateRandom: true, unknownField: 1 },
    { generateRandom: true, revokeExistingSessions: 'yes' },
  ];
  for (const p of invalidPayloads) {
    const r = await srv.api('POST', '/api/tunnel/password', p);
    assert.equal(r.status, 400, `非法参数 ${JSON.stringify(p)} 应返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.code, 'TUNNEL_INVALID_INPUT');
  }

  // 5) 强口令规则确定性拒绝各类弱口令
  const weakPasswords = [
    'Aa1!56789',       // 9 位（<10）
    'aaaaaaaaaa',      // 全相同
    'ababababab',      // ≤2 字符循环重复
    '0123456789',      // ASCII 单调步进 1
    'abcdefghij',      // 忽略大小写单调步进 1
    'AbCdEfGhIj',      // 混合大小写但忽略大小写仍单调步进 1
    'qwertyuiop',      // 仅命中 1 类字符
    'Strong123!\x07',  // 含 ASCII 控制字符
  ];
  for (const wp of weakPasswords) {
    const r = await srv.api('POST', '/api/tunnel/password', { password: wp });
    assert.equal(r.status, 400, `弱口令 ${JSON.stringify(wp)} 应返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.code, 'TUNNEL_WEAK_PASSWORD');
  }

  // 6) 非运行态经 /api/network/password 设 6 位弱口令兼容局域网，但不可启公网隧道（S2）
  const lanWeak = await srv.api('POST', '/api/network/password', { password: 'lan666' });
  assert.equal(lanWeak.status, 200, `非运行态 6 位局域网密码应兼容放行，实际 ${lanWeak.status}: ${lanWeak.text}`);
  const stAfterLan = await srv.api('GET', '/api/tunnel/status');
  assert.equal(stAfterLan.json?.authGate?.hasPassword, true);
  assert.equal(stAfterLan.json?.authGate?.hasStrongPassword, false);
  assert.equal(stAfterLan.json?.authGate?.readyForTunnel, false);
  const startWeak = await srv.api('POST', '/api/tunnel/start');
  assert.equal(startWeak.status, 409);
  assert.equal(startWeak.json?.code, 'TUNNEL_STRONG_PASSWORD_REQUIRED');

  // 7) 一键生成高熵随机强口令（仅响应返回一次明文，状态与日志零回显）
  const gen = await srv.api('POST', '/api/tunnel/password', { generateRandom: true, revokeExistingSessions: true });
  assert.equal(gen.status, 200, `生成随机强口令应返 200，实际 ${gen.status}: ${gen.text}`);
  assertNoStoreJson(gen, 'POST /api/tunnel/password');
  assert.equal(gen.json?.ok, true);
  assert.equal(gen.json?.hasStrongPassword, true);
  assert.equal(typeof gen.json?.generatedPassword, 'string');
  assert.ok(gen.json.generatedPassword.length >= 12, `随机强口令至少 12 位，实际 ${gen.json.generatedPassword.length}`);
  assert.equal(Number.isInteger(gen.json?.revokedCount), true);

  const stReady = await srv.api('GET', '/api/tunnel/status');
  assert.equal(stReady.json?.authGate?.readyForTunnel, true);
  assertNoSecretWindows(stReady.text, gen.json.generatedPassword, 'GET /api/tunnel/status');
  assertNoSecretWindows(srv.readLogs(), gen.json.generatedPassword, 'server.log');
});

test('T02 [隧道·快速隧道主路径、运行中改密同步与停止回收] 启停、短期 Cookie、运行中改密踢人、域名失效与进程树杀净（S2/S8/S9）', async () => {
  await ensureStopped();
  const pwd1 = await setStrongTunnelPassword(srv, 'R335!InitPass#2026');
  srv.clearFakeCfPids();
  srv.setFakeCfState({ mode: 'quick-ok', slug: 'r335-t02-quick' });

  // 1) 空体（无 Content-Type）启动默认快速隧道
  const started = await httpRaw(srv.port, { method: 'POST', path: '/api/tunnel/start' });
  assert.equal(started.status, 200, `空体启动快速隧道应返 200，实际 ${started.status}: ${started.text}`);
  assertNoStoreJson(started, 'POST /api/tunnel/start');
  assert.equal(started.json?.ok, true);
  const st = started.json?.status;
  assert.equal(st?.state, 'running');
  assert.equal(st?.mode, 'quick');
  assert.equal(st?.accessProfile, 'lan-parity');
  assert.equal(st?.durationMinutes, 240);
  assert.match(st?.publicUrl || '', /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com\/$/);
  assert.equal(st?.publicUrl, `https://${st.hostname}/`);
  assert.ok(Number.isFinite(st?.startedAt) && Number.isFinite(st?.expiresAt) && st.expiresAt > st.startedAt);
  assert.ok(st.remainingSec > 0 && st.remainingSec <= 240 * 60);
  assertNoSecretWindows(started.text, pwd1, 'start 响应');

  const host = st.hostname;

  // 2) 经活跃隧道登录并校验短期 Secure Cookie + auth-status 扩展字段 + WS 建连
  const lg1 = await tunnelLogin(srv.port, host, pwd1, { cfIp: '203.0.113.21' });
  assert.equal(lg1.status, 200, `隧道登录应返 200，实际 ${lg1.status}: ${lg1.text}`);
  assert.ok(lg1.cookie.pair, '登录响应必须签发会话 Cookie');
  assert.equal(lg1.cookie.httpOnly, true, 'Cookie 必须含 HttpOnly');
  assert.equal(lg1.cookie.secure, true, '隧道登录 Cookie 必须含 Secure');
  assert.equal(lg1.cookie.sameSite?.toLowerCase(), 'lax', 'Cookie 必须含 SameSite=Lax');
  assert.equal(lg1.cookie.path, '/', 'Cookie 必须含 Path=/');
  assert.ok(lg1.cookie.maxAge > 0 && lg1.cookie.maxAge <= 86400, `短期会话 Max-Age 须封顶 86400，实际 ${lg1.cookie.maxAge}`);

  const as1 = await httpRaw(srv.port, {
    method: 'GET',
    path: '/api/auth-status',
    headers: tunnelHeaders(host, { cfIp: '203.0.113.21', cookie: lg1.cookie.pair }),
  });
  assert.equal(as1.status, 200);
  assert.equal(as1.json?.required, true);
  assert.equal(as1.json?.authed, true);
  assert.equal(as1.json?.isLocal, false);
  assert.equal(as1.json?.viaTunnel, true);
  assert.equal(as1.json?.accessProfile, 'lan-parity');
  assert.ok(Number.isFinite(as1.json?.sessionExpiresAt) && as1.json.sessionExpiresAt > Date.now());

  const ws1 = await openWs(srv.port, {
    headers: tunnelHeaders(host, { cfIp: '203.0.113.21', cookie: lg1.cookie.pair }),
  });
  try {
    // 3) 运行中调用 POST /api/network/password 同步安全规则（S2）
    const clrRun = await srv.api('POST', '/api/network/password', { clear: true });
    assert.equal(clrRun.status, 409, `运行中清密应返 409，实际 ${clrRun.status}: ${clrRun.text}`);
    assert.equal(clrRun.json?.code, 'TUNNEL_PASSWORD_REQUIRED');

    const weakRun = await srv.api('POST', '/api/network/password', { password: 'short1' });
    assert.equal(weakRun.status, 400, `运行中改弱口令应返 400，实际 ${weakRun.status}: ${weakRun.text}`);
    assert.equal(weakRun.json?.code, 'TUNNEL_WEAK_PASSWORD');

    const pwd2 = 'R335@RotatedStrong#99';
    const rot = await srv.api('POST', '/api/network/password', { password: pwd2 });
    assert.equal(rot.status, 200, `运行中改强口令应返 200，实际 ${rot.status}: ${rot.text}`);

    // 旧会话与 WS 立即被吊销断开
    await ws1.waitClose(4000);
    const oldAfterRot = await httpRaw(srv.port, {
      method: 'GET',
      path: '/api/model',
      headers: tunnelHeaders(host, { cfIp: '203.0.113.21', cookie: lg1.cookie.pair }),
    });
    assert.equal(oldAfterRot.status, 401, '运行中修改口令后旧隧道 Cookie 必须立即 401');

    // 4) 用新强口令重新登录建 WS，测试 stop 未知字段拒绝 + 正常关闭回收全部资源
    const lg2 = await tunnelLogin(srv.port, host, pwd2, { cfIp: '203.0.113.22' });
    assert.equal(lg2.status, 200);
    const ws2 = await openWs(srv.port, {
      headers: tunnelHeaders(host, { cfIp: '203.0.113.22', cookie: lg2.cookie.pair }),
    });
    try {
      const badStop = await srv.api('POST', '/api/tunnel/stop', { revokeSessions: false });
      assert.equal(badStop.status, 400, 'POST /api/tunnel/stop 传入未知字段必须返 400');
      assert.equal(badStop.json?.code, 'TUNNEL_INVALID_INPUT');

      const pids = srv.readFakeCfPids();
      const stopped = await httpRaw(srv.port, { method: 'POST', path: '/api/tunnel/stop' });
      assert.equal(stopped.status, 200, `POST /api/tunnel/stop 应返 200，实际 ${stopped.status}: ${stopped.text}`);
      assertNoStoreJson(stopped, 'POST /api/tunnel/stop');
      assert.equal(stopped.json?.ok, true);
      assert.equal(stopped.json?.stopped, true);
      assert.ok(stopped.json.revokedCount >= 1, '关闭隧道须吊销至少 1 个活跃会话');
      assert.ok(stopped.json.disconnectedWs >= 1, '关闭隧道须断开至少 1 条关联 WS');
      assert.equal(stopped.json?.status?.state, 'stopped');

      await ws2.waitClose(4000);
      await assertPidsExited(pids, 'T02 stop 隧道进程树');

      // 原临时域名立即被 Host 白名单拒绝（S9）
      const afterStop = await httpRaw(srv.port, {
        method: 'GET',
        path: '/api/health',
        headers: tunnelHeaders(host, { cfIp: '203.0.113.22', cookie: lg2.cookie.pair }),
      });
      assert.equal(afterStop.status, 403, `隧道停止后原域名必须立刻 403，实际 ${afterStop.status}`);

      // 重复 stop 幂等
      const stopAgain = await srv.api('POST', '/api/tunnel/stop', {});
      assert.equal(stopAgain.status, 200);
      assert.equal(stopAgain.json?.ok, true);
      assert.equal(stopAgain.json?.stopped, false);
      assert.equal(stopAgain.json?.revokedCount, 0);
      assert.equal(stopAgain.json?.disconnectedWs, 0);
    } finally {
      ws2.close();
    }
  } finally {
    ws1.close();
  }
});

test('T03 [隧道·自定义时长与无限时长 null] 非法时长 400、durationMinutes:null 短期 24h 会话与边界正整数（S9）', async () => {
  await ensureStopped();
  const pwd = await setStrongTunnelPassword(srv, 'R335!DurCheck#2026');

  // 1) 非法 durationMinutes 全返 400 TUNNEL_INVALID_INPUT
  for (const bad of [0, -1, -60, 1.5, '60', 525601, true, {}]) {
    const r = await srv.api('POST', '/api/tunnel/start', { mode: 'quick', durationMinutes: bad });
    assert.equal(r.status, 400, `非法 durationMinutes=${JSON.stringify(bad)} 应返 400，实际 ${r.status}`);
    assert.equal(r.json?.code, 'TUNNEL_INVALID_INPUT');
  }

  // 2) 无限时长（durationMinutes: null）启动与短期 24h 会话约束
  srv.setFakeCfState({ mode: 'quick-ok', slug: 'r335-t03-inf' });
  const inf = await srv.api('POST', '/api/tunnel/start', { mode: 'quick', durationMinutes: null });
  assert.equal(inf.status, 200, `无限时长启动应返 200，实际 ${inf.status}: ${inf.text}`);
  assert.equal(inf.json?.status?.durationMinutes, null);
  assert.equal(inf.json?.status?.expiresAt, null);
  assert.equal(inf.json?.status?.remainingSec, null);

  const infHost = inf.json.status.hostname;
  const lgInf = await tunnelLogin(srv.port, infHost, pwd, { cfIp: '203.0.113.31' });
  assert.equal(lgInf.status, 200);
  assert.equal(lgInf.cookie.maxAge, 86400, `无限时长模式下登录会话 Max-Age 必须严格固定为 86400，实际 ${lgInf.cookie.maxAge}`);
  assert.equal(lgInf.cookie.secure, true);

  // 手动关闭可即时吊销无限时长隧道
  const stopInf = await srv.api('POST', '/api/tunnel/stop');
  assert.equal(stopInf.status, 200);
  assert.equal(stopInf.json?.stopped, true);
  const deadInf = await httpRaw(srv.port, {
    method: 'GET',
    path: '/api/model',
    headers: tunnelHeaders(infHost, { cookie: lgInf.cookie.pair }),
  });
  assert.equal(deadInf.status, 403, '无限时长隧道停用后原域名须立即 403');

  // 3) 最小自定义时长 1 分钟：登录后 Cookie Max-Age 不超过剩余时长（≤60s）
  srv.setFakeCfState({ mode: 'quick-ok', slug: 'r335-t03-1min' });
  const oneMin = await srv.api('POST', '/api/tunnel/start', { mode: 'quick', durationMinutes: 1 });
  assert.equal(oneMin.status, 200);
  assert.equal(oneMin.json?.status?.durationMinutes, 1);
  assert.ok(oneMin.json.status.remainingSec > 0 && oneMin.json.status.remainingSec <= 60);

  const lg1m = await tunnelLogin(srv.port, oneMin.json.status.hostname, pwd, { cfIp: '203.0.113.32' });
  assert.equal(lg1m.status, 200);
  assert.ok(lg1m.cookie.maxAge > 0 && lg1m.cookie.maxAge <= 60, `1 分钟隧道会话 Max-Age 须 ≤60，实际 ${lg1m.cookie.maxAge}`);
  await srv.api('POST', '/api/tunnel/stop');

  // 4) 最大合法自定义时长 525600 分钟（365 天）放行，但会话仍封顶 86400s
  srv.setFakeCfState({ mode: 'quick-ok', slug: 'r335-t03-365d' });
  const maxMin = await srv.api('POST', '/api/tunnel/start', { mode: 'quick', durationMinutes: 525600 });
  assert.equal(maxMin.status, 200);
  assert.equal(maxMin.json?.status?.durationMinutes, 525600);
  const lgMax = await tunnelLogin(srv.port, maxMin.json.status.hostname, pwd, { cfIp: '203.0.113.33' });
  assert.equal(lgMax.status, 200);
  assert.ok(lgMax.cookie.maxAge > 0 && lgMax.cookie.maxAge <= 86400, `365 天隧道会话 Max-Age 仍须封顶 86400，实际 ${lgMax.cookie.maxAge}`);
  await srv.api('POST', '/api/tunnel/stop');
});

test('T04 [隧道·命名隧道配置、0600 权限、损坏保护与零明文令牌] CRUD、argv 零令牌与 409 CORRUPTED（S10）', async () => {
  await ensureStopped();
  await setStrongTunnelPassword(srv, 'R335!NamedPass#2026');
  await srv.api('DELETE', '/api/tunnel/named-config').catch(() => {});

  // 1) 未配置时启动 named → 409 TUNNEL_NAMED_CONFIG_MISSING
  const miss = await srv.api('POST', '/api/tunnel/start', { mode: 'named' });
  assert.equal(miss.status, 409);
  assert.equal(miss.json?.code, 'TUNNEL_NAMED_CONFIG_MISSING');

  // 2) 非法 hostname 与 token 全部返 400 TUNNEL_INVALID_INPUT
  const SECRET_TOKEN = 'eyJhIjoiUjMzNV9TRUNSRVRfVE9LRU5fQUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVoiLCJ0IjoiMTIzNDU2In0=';
  for (const badHost of ['https://a.example.com', 'a.example.com:443', 'a.example.com/path', '*.example.com', '127.0.0.1', 'localhost', 'a.example.com.', 'singlelabel', 'bad host.com']) {
    const r = await srv.api('PUT', '/api/tunnel/named-config', { hostname: badHost, token: SECRET_TOKEN });
    assert.equal(r.status, 400, `非法 hostname=${badHost} 应返 400，实际 ${r.status}`);
    assert.equal(r.json?.code, 'TUNNEL_INVALID_INPUT');
  }
  for (const badTok of ['short_tok_12345', 'invalid token with spaces 1234567890', 'bad$shell;token1234567890']) {
    const r = await srv.api('PUT', '/api/tunnel/named-config', { hostname: 'chat-r335.example.com', token: badTok });
    assert.equal(r.status, 400, `非法 token=${badTok} 应返 400，实际 ${r.status}`);
    assert.equal(r.json?.code, 'TUNNEL_INVALID_INPUT');
  }

  // 3) 写入合法命名隧道配置：响应零明文令牌、落盘权限 0600
  const put1 = await srv.api('PUT', '/api/tunnel/named-config', {
    hostname: 'chat-r335.example.com',
    token: SECRET_TOKEN,
  });
  assert.equal(put1.status, 200, `PUT named-config 应返 200，实际 ${put1.status}: ${put1.text}`);
  assertNoStoreJson(put1, 'PUT /api/tunnel/named-config');
  assert.deepEqual(put1.json?.namedConfig, {
    configured: true,
    corrupted: false,
    hostname: 'chat-r335.example.com',
    hasToken: true,
  });
  assertNoSecretWindows(put1.text, SECRET_TOKEN, 'PUT named-config 响应');

  assert.equal(fs.existsSync(srv.tunnelConfigPath), true, '应写入 ~/.claude-gui/tunnel-config.json');
  if (process.platform !== 'win32') {
    const mode = fs.statSync(srv.tunnelConfigPath).mode & 0o777;
    assert.equal(mode, 0o600, `tunnel-config.json 权限必须为 0600，实际 0${mode.toString(8)}`);
  }

  // 4) 仅更新域名省略 token 保留原令牌
  const put2 = await srv.api('PUT', '/api/tunnel/named-config', { hostname: 'chat2-r335.example.com' });
  assert.equal(put2.status, 200);
  assert.equal(put2.json?.namedConfig?.hostname, 'chat2-r335.example.com');
  assert.equal(put2.json?.namedConfig?.hasToken, true);

  // 5) 启动命名隧道：进程命令行参数、状态响应与日志绝对零明文令牌（S10）
  srv.clearFakeCfCalls();
  srv.setFakeCfState({ mode: 'named-ok' });
  const started = await srv.api('POST', '/api/tunnel/start', { mode: 'named' });
  assert.equal(started.status, 200, `启动 named 隧道应返 200，实际 ${started.status}: ${started.text}`);
  assert.equal(started.json?.status?.state, 'running');
  assert.equal(started.json?.status?.mode, 'named');
  assert.equal(started.json?.status?.hostname, 'chat2-r335.example.com');
  assert.equal(started.json?.status?.publicUrl, 'https://chat2-r335.example.com/');

  const cfCalls = srv.readFakeCfCalls();
  assert.ok(cfCalls.length >= 1, '应记录到假 cloudflared 命名隧道调用');
  const argvJoined = cfCalls.map((c) => c.argv.join(' ')).join('\n');
  assertNoSecretWindows(argvJoined, SECRET_TOKEN, 'cloudflared 命令行参数 argv');
  assertNoSecretWindows(started.text, SECRET_TOKEN, 'start named 响应');
  assertNoSecretWindows(srv.readLogs(), SECRET_TOKEN, 'server.log');

  // 运行中删除命名配置 → 409 TUNNEL_ALREADY_RUNNING
  const delRunning = await srv.api('DELETE', '/api/tunnel/named-config');
  assert.equal(delRunning.status, 409);
  assert.equal(delRunning.json?.code, 'TUNNEL_ALREADY_RUNNING');

  await srv.api('POST', '/api/tunnel/stop');

  // 6) 损坏配置文件 → 409 TUNNEL_CONFIG_CORRUPTED 且不静默覆盖
  const brokenRaw = '{not-valid-json-r335';
  fs.writeFileSync(srv.tunnelConfigPath, brokenRaw, { mode: 0o600 });
  const stCorrupt = await srv.api('GET', '/api/tunnel/status');
  assert.equal(stCorrupt.status, 200);
  assert.equal(stCorrupt.json?.namedConfig?.corrupted, true);

  const startCorrupt = await srv.api('POST', '/api/tunnel/start', { mode: 'named' });
  assert.equal(startCorrupt.status, 409);
  assert.equal(startCorrupt.json?.code, 'TUNNEL_CONFIG_CORRUPTED');
  assert.equal(fs.readFileSync(srv.tunnelConfigPath, 'utf8'), brokenRaw, '配置损坏时绝不可静默覆盖磁盘原文件');

  const putPartial = await srv.api('PUT', '/api/tunnel/named-config', { hostname: 'chat3-r335.example.com' });
  assert.equal(putPartial.status, 409);
  assert.equal(putPartial.json?.code, 'TUNNEL_CONFIG_CORRUPTED');

  // 传入完整合法值可覆盖修复，随后 DELETE 清除
  const fixPut = await srv.api('PUT', '/api/tunnel/named-config', { hostname: 'chat3-r335.example.com', token: SECRET_TOKEN });
  assert.equal(fixPut.status, 200);
  assert.equal(fixPut.json?.namedConfig?.corrupted, false);
  const delOk = await srv.api('DELETE', '/api/tunnel/named-config');
  assert.equal(delOk.status, 200);
  assert.equal(delOk.json?.ok, true);
});

test('T05 [隧道·状态机并发、紧急熔断唤醒挂起启动与异常崩溃] starting 409/急停秒级唤醒 502/早退/运行中崩溃', async () => {
  await ensureStopped();
  await setStrongTunnelPassword(srv, 'R335!StatePass#2026');

  // 1) hang 模式：验证 starting 中并发 start/stop 409 BUSY，emergency-stop 立即唤醒挂起 start 返 502
  srv.clearFakeCfPids();
  srv.setFakeCfState({ mode: 'hang' });
  const t0 = Date.now();
  const pendingStart = srv.api('POST', '/api/tunnel/start', { mode: 'quick' });

  const enteredStarting = await waitFor(async () => {
    const s = await srv.api('GET', '/api/tunnel/status');
    return s.json?.state === 'starting';
  }, 5000, 80);
  assert.ok(enteredStarting, '挂起启动应进入 starting 状态');

  const dupStart = await srv.api('POST', '/api/tunnel/start', { mode: 'quick' });
  assert.equal(dupStart.status, 409);
  assert.equal(dupStart.json?.code, 'TUNNEL_BUSY');

  const stopBusy = await srv.api('POST', '/api/tunnel/stop');
  assert.equal(stopBusy.status, 409);
  assert.equal(stopBusy.json?.code, 'TUNNEL_BUSY');

  const badEmg = await srv.api('POST', '/api/tunnel/emergency-stop', { extra: 1 });
  assert.equal(badEmg.status, 400);
  assert.equal(badEmg.json?.code, 'TUNNEL_INVALID_INPUT');

  const hangPids = srv.readFakeCfPids();
  const emg = await httpRaw(srv.port, { method: 'POST', path: '/api/tunnel/emergency-stop' });
  assert.equal(emg.status, 200, `emergency-stop 应返 200，实际 ${emg.status}: ${emg.text}`);
  assert.equal(emg.json?.status?.state, 'stopped');

  const startRes = await pendingStart;
  const elapsed = Date.now() - t0;
  assert.equal(startRes.status, 502, `被 emergency-stop 打断的挂起 start 须返 502，实际 ${startRes.status}`);
  assert.equal(startRes.json?.code, 'TUNNEL_START_FAILED');
  assert.ok(elapsed < 10_000, `emergency-stop 须立即唤醒挂起 start 而非悬等 30s，实际耗时 ${elapsed}ms`);
  await assertPidsExited(hangPids, 'T05 emergency-stop 进程树');

  const auditEmg = await srv.api('GET', '/api/tunnel/audit');
  assert.ok(
    auditEmg.json?.events?.some((e) => e.event === 'tunnel_emergency_stopped'),
    '紧急关停须写入 tunnel_emergency_stopped 审计事件',
  );

  // 2) 早退失败 → 502 TUNNEL_START_FAILED，stop 幂等清错归 stopped
  srv.setFakeCfState({ mode: 'exit-fail' });
  const failStart = await srv.api('POST', '/api/tunnel/start', { mode: 'quick' });
  assert.equal(failStart.status, 502);
  assert.equal(failStart.json?.code, 'TUNNEL_START_FAILED');
  const clearErr = await srv.api('POST', '/api/tunnel/stop');
  assert.equal(clearErr.status, 200);
  assert.equal(clearErr.json?.stopped, false);
  assert.equal(clearErr.json?.status?.state, 'stopped');

  // 3) 运行中重复 start → 409 TUNNEL_ALREADY_RUNNING；异常崩溃后收敛并记 tunnel_exited
  srv.setFakeCfState({ mode: 'crash-after-start', slug: 'r335-t05-crash', crashAfterMs: 700 });
  const okStart = await srv.api('POST', '/api/tunnel/start', { mode: 'quick' });
  assert.equal(okStart.status, 200);
  const crashHost = okStart.json.status.hostname;

  const already = await srv.api('POST', '/api/tunnel/start', { mode: 'quick' });
  assert.equal(already.status, 409);
  assert.equal(already.json?.code, 'TUNNEL_ALREADY_RUNNING');

  const exited = await waitFor(async () => {
    const s = await srv.api('GET', '/api/tunnel/status');
    return s.json?.state !== 'running';
  }, 5000, 100);
  assert.ok(exited, '底层隧道崩溃后状态应自动退出 running');

  const deadHost = await httpRaw(srv.port, { method: 'GET', path: '/api/health', headers: tunnelHeaders(crashHost) });
  assert.equal(deadHost.status, 403, '隧道异常退出后原域名须立即从白名单注销');

  const auditCrash = await srv.api('GET', '/api/tunnel/audit');
  assert.ok(
    auditCrash.json?.events?.some((e) => e.event === 'tunnel_exited'),
    '底层隧道意外退出须记录 tunnel_exited 审计事件',
  );
  await srv.api('POST', '/api/tunnel/stop');
});

test('T06 [隧道·二进制缺失 503 与错误码优先级] 强口令(409) > 命名配置(409) > 二进制缺失(503)', async () => {
  const noCfSrv = await startIsolatedServer({ tag: 't06-nocf', omitCloudflared: true });
  try {
    const st = await noCfSrv.api('GET', '/api/tunnel/status');
    assert.equal(st.status, 200);

    // 优先级 4：未设强口令必先返 409 TUNNEL_STRONG_PASSWORD_REQUIRED（高于 503）
    const r1 = await noCfSrv.api('POST', '/api/tunnel/start', { mode: 'quick' });
    assert.equal(r1.status, 409);
    assert.equal(r1.json?.code, 'TUNNEL_STRONG_PASSWORD_REQUIRED');

    // 优先级 5：设强口令后 named 缺配置先返 409 TUNNEL_NAMED_CONFIG_MISSING（高于 503）
    await setStrongTunnelPassword(noCfSrv, 'R335!Priority#2026');
    const r2 = await noCfSrv.api('POST', '/api/tunnel/start', { mode: 'named' });
    assert.equal(r2.status, 409);
    assert.equal(r2.json?.code, 'TUNNEL_NAMED_CONFIG_MISSING');

    // 优先级 6：在 macOS 沙箱隔离（已屏蔽宿主及仓库 cloudflared）或无可用二进制的环境下，quick 模式必返 503 TUNNEL_BINARY_MISSING
    if (noCfSrv.sandboxActive || st.json?.binary?.available === false) {
      assert.equal(st.json?.binary?.available, false, `omitCloudflared 下 binary.available 必为 false，实际 ${JSON.stringify(st.json?.binary)}`);
      assert.equal(st.json.binary.source, null);
      const r3 = await noCfSrv.api('POST', '/api/tunnel/start', { mode: 'quick' });
      assert.equal(r3.status, 503, `缺失 cloudflared 时应返 503，实际 ${r3.status}: ${r3.text}`);
      assert.equal(r3.json?.code, 'TUNNEL_BINARY_MISSING');
    }
  } finally {
    await noCfSrv.stop();
  }
});

test('T07 [隧道·会话列表、单设备踢下线、重登撤销旧会话、64 满额 LRU 淘汰与审计清空] 审计归零但保实时在线数（S7/S8/S19）', async () => {
  await ensureStopped();
  const pwd = await setStrongTunnelPassword(srv, 'R335!SessAudit#2026');
  srv.setFakeCfState({ mode: 'quick-ok', slug: 'r335-t07-sess' });

  const started = await srv.api('POST', '/api/tunnel/start', { mode: 'quick' });
  assert.equal(started.status, 200);
  const host = started.json.status.hostname;

  const sockets = [];
  try {
    // 1) 登录两台设备并挂 WS
    const devA = await tunnelLogin(srv.port, host, pwd, {
      cfIp: '203.0.113.71',
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    });
    const devB = await tunnelLogin(srv.port, host, pwd, {
      cfIp: '198.51.100.72',
      ua: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
    });
    assert.equal(devA.status, 200);
    assert.equal(devB.status, 200);

    const wsA = await openWs(srv.port, { headers: tunnelHeaders(host, { cfIp: '203.0.113.71', cookie: devA.cookie.pair }) });
    const wsB = await openWs(srv.port, { headers: tunnelHeaders(host, { cfIp: '198.51.100.72', cookie: devB.cookie.pair }) });
    sockets.push(wsA, wsB);

    // 2) 会话列表脱敏展示且不泄露密码/Cookie 原文
    const list1 = await srv.api('GET', '/api/tunnel/sessions');
    assert.equal(list1.status, 200);
    assertNoStoreJson(list1, 'GET /api/tunnel/sessions');
    assert.equal(list1.json?.sessions?.length, 2);
    assertNoSecretWindows(list1.text, pwd, 'GET /api/tunnel/sessions');
    assertNoSecretWindows(list1.text, devA.cookie.value, 'GET /api/tunnel/sessions cookie');
    for (const s of list1.json.sessions) {
      assert.ok(s.sid && s.scope && s.maskedIp && s.uaSummary && s.issuedAt && s.lastSeenAt && s.expiresAt);
      assert.ok(!s.maskedIp.includes('113.71') && !s.maskedIp.includes('100.72'), `IP 必须脱敏，实际 ${s.maskedIp}`);
    }

    // 3) 单会话踢下线仅踢 A，B 不受影响；不存在 sid 返 404
    const sessA = list1.json.sessions.find((s) => s.maskedIp.startsWith('203.0.'));
    assert.ok(sessA, '应按脱敏 IP 找到设备 A 会话');
    const kickA = await srv.api('DELETE', `/api/tunnel/sessions/${encodeURIComponent(sessA.sid)}`);
    assert.equal(kickA.status, 200);
    assert.equal(kickA.json?.ok, true);
    assert.equal(kickA.json?.sid, sessA.sid);
    assert.equal(kickA.json?.disconnectedWs, 1);

    await wsA.waitClose(4000);
    const probeA = await httpRaw(srv.port, { method: 'GET', path: '/api/model', headers: tunnelHeaders(host, { cookie: devA.cookie.pair }) });
    assert.equal(probeA.status, 401, '被踢会话 Cookie 必须立刻 401');
    const probeB = await httpRaw(srv.port, { method: 'GET', path: '/api/model', headers: tunnelHeaders(host, { cookie: devB.cookie.pair }) });
    assert.equal(probeB.status, 200, '未踢会话 B 应保持有效');

    const kickMissing = await srv.api('DELETE', '/api/tunnel/sessions/nonexistent-sid-r335');
    assert.equal(kickMissing.status, 404);
    assert.equal(kickMissing.json?.code, 'TUNNEL_SESSION_NOT_FOUND');

    // 4) 携带旧有效 Cookie 再次 POST /api/login 自动撤销旧会话（S7）
    const relogB = await tunnelLogin(srv.port, host, pwd, {
      cfIp: '198.51.100.72',
      cookie: devB.cookie.pair,
    });
    assert.equal(relogB.status, 200);
    assert.notEqual(relogB.cookie.value, devB.cookie.value, '重复登录须签发新会话');
    const oldBCheck = await httpRaw(srv.port, { method: 'GET', path: '/api/model', headers: tunnelHeaders(host, { cookie: devB.cookie.pair }) });
    assert.equal(oldBCheck.status, 401, '携带旧 Cookie 重新登录后旧会话须自动撤销');

    // 5) 64 会话上限与最久未活跃 LRU 淘汰并断开 WS（S7）
    // 当前有 1 个活跃会话（relogB），为其挂载 WS 并保持最久未活跃，随后再新登录 64 个会话（第 65 个触发淘汰 relogB）
    const wsOldest = await openWs(srv.port, { headers: tunnelHeaders(host, { cfIp: '198.51.100.72', cookie: relogB.cookie.pair }) });
    sockets.push(wsOldest);
    await sleep(30); // 确保 relogB 的 lastSeenAt 严格早于后续会话

    for (let i = 1; i <= 64; i += 1) {
      const r = await tunnelLogin(srv.port, host, pwd, { cfIp: `198.51.101.${(i % 200) + 1}` });
      assert.equal(r.status, 200, `第 ${i} 个新会话登录应返 200，实际 ${r.status}`);
    }
    const listCap = await srv.api('GET', '/api/tunnel/sessions');
    assert.equal(listCap.status, 200);
    assert.equal(listCap.json?.sessions?.length, 64, '活跃会话总数必须严格封顶 64');
    await wsOldest.waitClose(4000);
    const evictedCheck = await httpRaw(srv.port, { method: 'GET', path: '/api/model', headers: tunnelHeaders(host, { cookie: relogB.cookie.pair }) });
    assert.equal(evictedCheck.status, 401, '满 64 会话淘汰后最久未活跃会话 Cookie 须立即 401');

    // 6) 纯内存审计结构校验 + DELETE /api/tunnel/audit 清零累计但保留真实 activeSessions（S19）
    const auditBefore = await srv.api('GET', '/api/tunnel/audit');
    assert.equal(auditBefore.status, 200);
    assertNoStoreJson(auditBefore, 'GET /api/tunnel/audit');
    assert.equal(auditBefore.json?.limit, 200);
    assert.ok(auditBefore.json.events.length > 0 && auditBefore.json.events.length <= 200);
    assert.equal(auditBefore.json.stats?.activeSessions, 64);
    assert.ok(auditBefore.json.stats.authSuccessCount > 0);
    for (let i = 0; i < auditBefore.json.events.length; i += 1) {
      const ev = auditBefore.json.events[i];
      assert.ok(AUDIT_EVENTS.has(ev.event), `审计 event 不在闭集内: ${ev.event}`);
      assert.ok(['tunnel', 'lan', 'system'].includes(ev.source), `审计 source 不在闭集内: ${ev.source}`);
      if (i > 0) {
        assert.ok(auditBefore.json.events[i - 1].ts >= ev.ts, '审计事件必须按时间倒序（最新在前）');
      }
    }

    const cleared = await srv.api('DELETE', '/api/tunnel/audit');
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json?.ok, true);
    assert.equal(cleared.json?.stats?.authSuccessCount, 0);
    assert.equal(cleared.json?.stats?.authFailureCount, 0);
    assert.equal(cleared.json?.stats?.blockedLocalOnlyCount, 0);
    assert.equal(cleared.json?.stats?.activeSessions, 64, '清空审计后实时 activeSessions 必须保留当前真实在线数');

    const auditAfter = await srv.api('GET', '/api/tunnel/audit');
    assert.equal(auditAfter.json?.events?.length, 0);
    assert.equal(auditAfter.json?.stats?.activeSessions, 64);
  } finally {
    for (const s of sockets) s.close();
    await ensureStopped();
  }
});
