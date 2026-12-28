// r335 纯黑盒验收（二）：路径规范化、前置门禁、LOCAL_ONLY 硬隔离、三级策略、WS 帧白名单、敏感目录剪枝与兼容回归（T08–T14）
// 依据：.devflow/r335-cloudflared-tunnel-and-remote-host-接口.md（§1.1–§1.3, §2.7, §4.1, S3–S8, S10, S12, S13, S19）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  LAN_IP,
  startIsolatedServer,
  httpRaw,
  rawTcpRequest,
  tunnelHeaders,
  tunnelLogin,
  wsHandshakeAttempt,
  openWs,
  assertNoStoreJson,
  setStrongTunnelPassword,
  createSshKeyFile,
} from './lib.mjs';

const srv = await startIsolatedServer({ tag: 't08-t14' });
const STRONG_PWD = 'R335!SecGate#2026';
let strongPwdReady = false;

after(async () => {
  await srv.stop();
});

async function startQuickAndLogin({ accessProfile = 'lan-parity', slug = 'r335-sec', cfIp = '203.0.113.50' } = {}) {
  if (!strongPwdReady) {
    await setStrongTunnelPassword(srv, STRONG_PWD);
    strongPwdReady = true;
  }
  await srv.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
  srv.setFakeCfState({ mode: 'quick-ok', slug });
  const started = await srv.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile });
  assert.equal(started.status, 200, `启动隧道(${accessProfile})应返 200，实际 ${started.status}: ${started.text}`);
  const host = started.json.status.hostname;
  const lg = await tunnelLogin(srv.port, host, STRONG_PWD, { cfIp });
  assert.equal(lg.status, 200, `隧道登录应返 200，实际 ${lg.status}: ${lg.text}`);
  return { host, cookie: lg.cookie.pair, headers: (extra = {}) => tunnelHeaders(host, { cfIp, cookie: lg.cookie.pair, extra }) };
}

test('T08 [安全·统一路径规范化与前置门禁] 400 INVALID_REQUEST_PATH、规范化绕过 403 LOCAL_ONLY 与跨站/无 Host 门禁（S3/S5）', async () => {
  const { host, cookie } = await startQuickAndLogin({ slug: 'r335-t08-norm', cfIp: '203.0.113.81' });
  try {
    // 1) 原始请求目标硬校验：绝对 URI / # 片段 / 畸形百分号 / 反斜杠 / 控制字符 → 400 INVALID_REQUEST_PATH
    const malformedTargets = [
      `GET http://127.0.0.1:${srv.port}/api/tunnel/status HTTP/1.1\r\nHost: ${host}\r\nCF-Ray: t08-1\r\nCF-Connecting-IP: 203.0.113.81\r\nCF-Visitor: {"scheme":"https"}\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`,
      `POST /api/tunnel/start#bypass HTTP/1.1\r\nHost: ${host}\r\nOrigin: https://${host}\r\nCF-Ray: t08-2\r\nCF-Connecting-IP: 203.0.113.81\r\nCF-Visitor: {"scheme":"https"}\r\nCookie: ${cookie}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
      `GET /api/tunnel/%ZZstatus HTTP/1.1\r\nHost: ${host}\r\nCF-Ray: t08-3\r\nCF-Connecting-IP: 203.0.113.81\r\nCF-Visitor: {"scheme":"https"}\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`,
      `GET /api/tunnel\\status HTTP/1.1\r\nHost: ${host}\r\nCF-Ray: t08-4\r\nCF-Connecting-IP: 203.0.113.81\r\nCF-Visitor: {"scheme":"https"}\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`,
      `GET /api/files/%5cread HTTP/1.1\r\nHost: ${host}\r\nCF-Ray: t08-5\r\nCF-Connecting-IP: 203.0.113.81\r\nCF-Visitor: {"scheme":"https"}\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`,
      `GET /api/tunnel/%00status HTTP/1.1\r\nHost: ${host}\r\nCF-Ray: t08-6\r\nCF-Connecting-IP: 203.0.113.81\r\nCF-Visitor: {"scheme":"https"}\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`,
    ];
    for (const raw of malformedTargets) {
      const r = await rawTcpRequest(srv.port, raw);
      assert.equal(r.status, 400, `畸形请求目标应返 400，实际 ${r.status}: ${r.text} (raw=${raw.split('\r\n')[0]})`);
      assert.equal(r.json?.ok, false);
      assert.equal(r.json?.code, 'INVALID_REQUEST_PATH');
    }

    // 2) 合法路径规范化变体（大小写/多斜杠/百分号编码/相对段/尾斜杠）一律拦截 403 LOCAL_ONLY
    const bypassPaths = [
      ['GET', '/api/Tunnel/Status'],
      ['POST', '//api//restart'],
      ['GET', '/api/%74unnel/status'],
      ['POST', '/api/chat/../tunnel/start'],
      ['GET', '/api/remote-hosts/'],
      ['GET', '/api/./network'],
    ];
    for (const [method, p] of bypassPaths) {
      const r = await httpRaw(srv.port, {
        method,
        path: p,
        headers: tunnelHeaders(host, { cfIp: '203.0.113.81', cookie }),
      });
      assert.equal(r.status, 403, `路径绕过 ${method} ${p} 必须返 403，实际 ${r.status}: ${r.text}`);
      assertNoStoreJson(r, `${method} ${p}`);
      assert.equal(r.json?.code, 'LOCAL_ONLY');
    }

    // 3) 前置 Host 与跨站 Origin / Sec-Fetch-Site 门禁（S5）
    const evilHost = await httpRaw(srv.port, {
      method: 'GET',
      path: '/api/model',
      headers: { Host: 'evil.attacker.invalid', Cookie: cookie },
    });
    assert.equal(evilHost.status, 403);

    // 伪造 Host: localhost + CF-Ray：未登录 401，已登录访本机端点 403 LOCAL_ONLY
    const forgedUnauth = await httpRaw(srv.port, {
      method: 'GET',
      path: '/api/tunnel/status',
      headers: { Host: 'localhost', 'CF-Ray': 'forged-ray', 'CF-Connecting-IP': '203.0.113.82' },
    });
    assert.equal(forgedUnauth.status, 401, `伪造 localhost+CF-Ray 未登录须返 401，实际 ${forgedUnauth.status}`);

    const forgedAuthed = await httpRaw(srv.port, {
      method: 'GET',
      path: '/api/tunnel/status',
      headers: { Host: 'localhost', 'CF-Ray': 'forged-ray', 'CF-Connecting-IP': '203.0.113.82', Cookie: cookie },
    });
    assert.equal(forgedAuthed.status, 403);
    assert.equal(forgedAuthed.json?.code, 'LOCAL_ONLY');

    // 跨站 Origin 与无 Origin 跨站 Sec-Fetch-Site → 403
    const crossOrigin = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/model',
      headers: tunnelHeaders(host, { cfIp: '203.0.113.81', cookie, origin: 'https://evil.site' }),
    });
    assert.equal(crossOrigin.status, 403);

    const crossFetchSite = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/model',
      headers: tunnelHeaders(host, {
        cfIp: '203.0.113.81',
        cookie,
        origin: null,
        extra: { 'Sec-Fetch-Site': 'cross-site' },
      }),
    });
    assert.equal(crossFetchSite.status, 403);

    // 4) 本机回环无 CF 头 HTTP/1.0 缺 Host 探测放行 200；非回环套接字无 Host 请求直接 403（S5）
    const localNoHost = await rawTcpRequest(srv.port, 'GET /api/health HTTP/1.0\r\nConnection: close\r\n\r\n');
    assert.equal(localNoHost.status, 200, '本机回环直连 HTTP/1.0 无 Host 探测应放行 200');

    if (LAN_IP) {
      const lanSrv = await startIsolatedServer({ tag: 't08-lan-nohost', host: '0.0.0.0' });
      try {
        const lanNoHost = await rawTcpRequest(
          lanSrv.port,
          'GET /api/auth-status HTTP/1.0\r\nConnection: close\r\n\r\n',
          { target: LAN_IP },
        );
        assert.equal(lanNoHost.status, 403, `非回环套接字缺失 Host 头必须返 403，实际 ${lanNoHost.status}`);
      } finally {
        await lanSrv.stop();
      }
    }
  } finally {
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

test('T09 [安全·绝对 LOCAL_ONLY 全清单硬隔离] 已认证外部客户端访问全部本机专属端点一律 403 LOCAL_ONLY 并入审计（S3）', async () => {
  await srv.api('DELETE', '/api/tunnel/audit');
  const { headers } = await startQuickAndLogin({ slug: 'r335-t09-lo', cfIp: '203.0.113.91' });
  try {
    const endpoints = [
      // 隧道管理
      ['GET', '/api/tunnel/status'],
      ['POST', '/api/tunnel/stop'],
      ['POST', '/api/tunnel/emergency-stop'],
      ['GET', '/api/tunnel/sessions'],
      ['GET', '/api/tunnel/audit'],
      // 远程主机
      ['GET', '/api/remote-hosts'],
      ['POST', '/api/remote-hosts'],
      ['GET', '/api/remote-hosts/ssh-keys'],
      // 网络/口令/重启
      ['GET', '/api/network'],
      ['POST', '/api/network/password'],
      ['POST', '/api/restart'],
      // 桌面操控与本机权限钩子
      ['GET', '/api/computer-use/status'],
      ['POST', '/api/permissions/request'],
      // 本机系统交互与宿主能力
      ['POST', '/api/screenshot'],
      ['POST', '/api/pick-directory'],
      ['POST', '/api/open-url'],
      ['POST', '/api/files/open'],
      ['POST', '/api/files/reveal'],
      ['GET', '/api/media/list'],
      ['GET', '/api/web-preview/status'],
      ['GET', '/api/bots'],
      ['GET', '/api/remote-control/status'],
      // CLI 安装更新与本机诊断
      ['POST', '/api/claude-update'],
      ['PUT', '/api/claude-update-channel'],
      ['POST', '/api/claude-install'],
      ['PUT', '/api/claude-active'],
      ['POST', '/api/env-check/install'],
      ['POST', '/api/download-update'],
      ['POST', '/api/update-cleanup/old'],
      ['GET', '/api/diagnostics/local'],
      ['POST', '/api/diagnostics/doctor'],
      // 公网隧道额外终端硬隔离
      ['GET', '/api/terminal/status'],
    ];

    for (const [method, p] of endpoints) {
      const r = await httpRaw(srv.port, {
        method,
        path: p,
        headers: headers({ 'Content-Type': 'application/json' }),
        body: method === 'GET' ? undefined : {},
      });
      assert.equal(r.status, 403, `${method} ${p} 必须返 403 LOCAL_ONLY，实际 ${r.status}: ${r.text}`);
      assertNoStoreJson(r, `${method} ${p}`);
      assert.equal(r.json?.ok, false);
      assert.equal(r.json?.code, 'LOCAL_ONLY', `${method} ${p} code 须为 LOCAL_ONLY，实际 ${r.json?.code}`);
      assert.equal(typeof r.json?.error, 'string');
    }

    const audit = await srv.api('GET', '/api/tunnel/audit');
    assert.equal(audit.status, 200);
    assert.ok(
      audit.json.stats.blockedLocalOnlyCount >= endpoints.length,
      `审计 blockedLocalOnlyCount(${audit.json.stats.blockedLocalOnlyCount}) 应记录全部 ${endpoints.length} 次拦截`,
    );
    assert.ok(audit.json.events.some((e) => e.event === 'local_only_blocked'));
  } finally {
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

test('T10 [安全·HTTP 301 重定向、登录限速与 POST /api/logout 门禁顺序] 明文 301 不扣桶、5 错 429 与未登录幂等登出（S6/S7/S8）', async () => {
  const { host, cookie } = await startQuickAndLogin({ slug: 'r335-t10-redir', cfIp: '203.0.113.101' });
  try {
    // 1) CF-Visitor: http → 301 到 https://<host><path>，且 POST /api/login 不验密也不扣限速桶（S6）
    const ipHttp = '198.51.100.101';
    for (const [m, p] of [['GET', '/'], ['GET', '/api/auth-status']]) {
      const r = await httpRaw(srv.port, {
        method: m,
        path: p,
        headers: tunnelHeaders(host, { cfIp: ipHttp, visitorScheme: 'http' }),
      });
      assert.equal(r.status, 301, `${m} ${p} HTTP 边缘访问应返 301，实际 ${r.status}`);
      assert.equal(r.headers.location, `https://${host}${p}`);
    }
    for (let i = 0; i < 6; i += 1) {
      const r = await tunnelLogin(srv.port, host, 'WrongPass!000', { cfIp: ipHttp, visitorScheme: 'http' });
      assert.equal(r.status, 301, `第 ${i + 1} 次明文 HTTP 登录应直接 301`);
      assert.equal(r.headers.location, `https://${host}/api/login`);
    }
    // 同一 IP 随后改走 HTTPS 错密 1 次，必须返 401 而非 429（证明 301 未消耗限速配额）
    const firstHttpsWrong = await tunnelLogin(srv.port, host, 'WrongPass!000', { cfIp: ipHttp, visitorScheme: 'https' });
    assert.equal(firstHttpsWrong.status, 401, '明文 HTTP 301 绝不可计入登录限速桶');

    // 2) HTTPS 同 IP 累计错 5 次后第 6 次返 429 含剩余秒数，异 IP 不连坐（S7）
    const ipLock = '198.51.100.102';
    const ipOther = '198.51.100.103';
    for (let i = 1; i <= 5; i += 1) {
      const r = await tunnelLogin(srv.port, host, 'WrongPass!111', { cfIp: ipLock });
      assert.equal(r.status, 401, `第 ${i} 次错密应 401，实际 ${r.status}`);
    }
    const locked = await tunnelLogin(srv.port, host, 'WrongPass!111', { cfIp: ipLock });
    assert.equal(locked.status, 429, `第 6 次错密应返 429，实际 ${locked.status}`);
    assert.match(String(locked.json?.error || ''), /\d+/, '429 响应须包含剩余锁定秒数');

    const otherNotLocked = await tunnelLogin(srv.port, host, 'WrongPass!111', { cfIp: ipOther });
    assert.equal(otherNotLocked.status, 401, '不同 CF-Connecting-IP 桶不得连坐');

    // 3) POST /api/logout 位于同源门禁之后、密码鉴权之前（S8）
    // 跨站调用被 403 拦截且不影响已登录会话
    const csrfLogout = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/logout',
      headers: tunnelHeaders(host, { cfIp: '203.0.113.101', cookie, origin: 'https://evil.example' }),
    });
    assert.equal(csrfLogout.status, 403, '跨站 Origin 调用 POST /api/logout 必须返 403');
    const stillAuthed = await httpRaw(srv.port, {
      method: 'GET',
      path: '/api/model',
      headers: tunnelHeaders(host, { cfIp: '203.0.113.101', cookie }),
    });
    assert.equal(stillAuthed.status, 200, '跨站 logout 被拦截后原会话应保持有效');

    // 已登录同源 logout：关闭 WS、清 Cookie（带 Secure）、原 Cookie 立即 401
    const ws = await openWs(srv.port, { headers: tunnelHeaders(host, { cfIp: '203.0.113.101', cookie }) });
    try {
      const out1 = await httpRaw(srv.port, {
        method: 'POST',
        path: '/api/logout',
        headers: tunnelHeaders(host, { cfIp: '203.0.113.101', cookie }),
      });
      assert.equal(out1.status, 200);
      assert.equal(out1.json?.ok, true);
      const setCookieRaw = (Array.isArray(out1.headers['set-cookie']) ? out1.headers['set-cookie'] : [out1.headers['set-cookie'] || '']).join('; ');
      assert.match(setCookieRaw, /Max-Age=0|Expires=/i, 'logout 须响应清除登录 Cookie');
      assert.match(setCookieRaw, /Secure/i, '隧道来源 logout 清除 Cookie 须附带 Secure');
      await ws.waitClose(4000);

      const afterOut = await httpRaw(srv.port, {
        method: 'GET',
        path: '/api/model',
        headers: tunnelHeaders(host, { cfIp: '203.0.113.101', cookie }),
      });
      assert.equal(afterOut.status, 401, 'logout 后原 Cookie 须立即 401');

      // 未登录/已撤销态再次同源调用 POST /api/logout 依然幂等返 200（位于密码鉴权之前）
      const outAnon = await httpRaw(srv.port, {
        method: 'POST',
        path: '/api/logout',
        headers: tunnelHeaders(host, { cfIp: '203.0.113.101', cookie: null }),
      });
      assert.equal(outAnon.status, 200, '未登录态同源 POST /api/logout 须幂等返 200');
      assert.equal(outAnon.json?.ok, true);
    } finally {
      ws.close();
    }
  } finally {
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

test('T11 [安全·动态托管隧道 WebSocket 强源校验与帧白名单] 缺/http Origin 拒握手，仅放 ping/session-focus，禁 term 与未知帧（S4）', async () => {
  const { host, cookie } = await startQuickAndLogin({ slug: 'r335-t11-ws', cfIp: '203.0.113.111' });
  try {
    // 1) 握手阶段强 Origin 校验：缺 Origin / http:// / 跨站 Origin 均拒绝
    const noOrigin = await wsHandshakeAttempt(srv.port, {
      headers: tunnelHeaders(host, { cfIp: '203.0.113.111', cookie, origin: null }),
    });
    assert.equal(noOrigin.upgraded, false, '动态托管隧道 WS 缺失 Origin 必须拒绝握手');

    const httpOrigin = await wsHandshakeAttempt(srv.port, {
      headers: tunnelHeaders(host, { cfIp: '203.0.113.111', cookie, origin: `http://${host}` }),
    });
    assert.equal(httpOrigin.upgraded, false, '动态托管隧道 WS 明文 http:// Origin 必须拒绝握手');

    const evilOrigin = await wsHandshakeAttempt(srv.port, {
      headers: tunnelHeaders(host, { cfIp: '203.0.113.111', cookie, origin: 'https://evil.example' }),
    });
    assert.equal(evilOrigin.upgraded, false, '动态托管隧道 WS 跨站 Origin 必须拒绝握手');

    // 2) 精确 https://<hostname> 握手成功
    const ws = await openWs(srv.port, {
      headers: tunnelHeaders(host, { cfIp: '203.0.113.111', cookie, origin: `https://${host}` }),
    });
    try {
      // 白名单控制帧 ping / session-focus 放行不报 LOCAL_ONLY
      ws.send({ type: 'ping' });
      ws.send({ type: 'session-focus', sessionId: 'demo-session-r335' });

      // 终端控制帧 → term-error TERM_LOCAL_ONLY
      ws.send({ type: 'term-open', id: 'r335-term-block-1', cols: 80, rows: 24 });
      const termErr = await ws.next((m) => m.type === 'term-error' && m.id === 'r335-term-block-1');
      assert.equal(termErr.code, 'TERM_LOCAL_ONLY');

      // 任意非白名单上行控制帧 → ws-error LOCAL_ONLY 并记入审计
      ws.send({ type: 'r335-disallowed-ctrl-frame', payload: 'test' });
      const wsErr = await ws.next((m) => m.type === 'ws-error');
      assert.equal(wsErr.code, 'LOCAL_ONLY');
      assert.equal(typeof wsErr.error, 'string');

      const audit = await srv.api('GET', '/api/tunnel/audit');
      assert.ok(audit.json.events.some((e) => e.event === 'local_only_blocked'));
    } finally {
      ws.close();
    }
  } finally {
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

test('T12 [安全·动态托管隧道三级权限策略] lan-parity 默认放通工作区 vs standard 收紧 vs readonly-approve Fail-Closed（S12）', async () => {
  const workFile = path.join(srv.workDir, 't12-workspace-file.txt');
  fs.writeFileSync(workFile, 'INITIAL_CONTENT_T12\n');
  createSshKeyFile(srv.home, 'id_t12_probe');

  // ① 默认 lan-parity：可读写普通工作区文件，但绝对 LOCAL_ONLY 与敏感目录仍 403 LOCAL_ONLY
  {
    const { headers } = await startQuickAndLogin({ accessProfile: 'lan-parity', slug: 'r335-t12-lan', cfIp: '203.0.113.121' });
    const rd = await httpRaw(srv.port, { method: 'GET', path: `/api/files/read?path=${encodeURIComponent(workFile)}`, headers: headers() });
    assert.equal(rd.status, 200, `lan-parity 应允许读普通工作区文件，实际 ${rd.status}: ${rd.text}`);

    const wr = await httpRaw(srv.port, {
      method: 'PUT',
      path: '/api/files/write',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: { path: workFile, content: 'LAN_PARITY_UPDATED\n' },
    });
    assert.equal(wr.status, 200, `lan-parity 应允许写普通工作区文件，实际 ${wr.status}: ${wr.text}`);
    assert.equal(fs.readFileSync(workFile, 'utf8'), 'LAN_PARITY_UPDATED\n');

    const blockedLo = await httpRaw(srv.port, { method: 'GET', path: '/api/tunnel/status', headers: headers() });
    assert.equal(blockedLo.status, 403);
    assert.equal(blockedLo.json?.code, 'LOCAL_ONLY');

    const blockedSens = await httpRaw(srv.port, {
      method: 'GET',
      path: `/api/files/read?path=${encodeURIComponent(path.join(srv.sshDir, 'id_t12_probe'))}`,
      headers: headers(),
    });
    assert.equal(blockedSens.status, 403);
    assert.equal(blockedSens.json?.code, 'LOCAL_ONLY');
    await srv.api('POST', '/api/tunnel/stop');
  }

  // ② standard 模式：只读工作区放行；提权/永久审批/写删文件/全局配置修改一律 403 TUNNEL_SCOPE_RESTRICTED
  {
    const { headers } = await startQuickAndLogin({ accessProfile: 'standard', slug: 'r335-t12-std', cfIp: '203.0.113.122' });
    const as = await httpRaw(srv.port, { method: 'GET', path: '/api/auth-status', headers: headers() });
    assert.equal(as.json?.accessProfile, 'standard');

    const rdOk = await httpRaw(srv.port, { method: 'GET', path: `/api/files/read?path=${encodeURIComponent(workFile)}`, headers: headers() });
    assert.equal(rdOk.status, 200, 'standard 模式应放行普通工作区只读');

    const beforeContent = fs.readFileSync(workFile, 'utf8');
    const stdBlocked = [
      ['POST', '/api/chat/permission-mode', { sessionId: 's1', permissionMode: 'bypassPermissions' }],
      ['POST', '/api/chat', { message: 'hi', permissionMode: 'bypassPermissions' }],
      ['POST', '/api/chat/queue', { message: 'hi', permissionMode: 'auto' }],
      ['POST', '/api/chat/queue/promote', { permissionMode: 'acceptEdits' }],
      ['POST', '/api/chat/steer', { message: 'hi', permissionMode: 'dontAsk' }],
      ['POST', '/api/permissions/respond/req-1', { decision: 'allow', always: true }],
      ['POST', '/api/permissions/respond/req-1', { decision: 'allow', authorizeDir: 'permanent' }],
      ['POST', '/api/permissions/respond/req-1', { decision: 'allow', updatedPermissions: [{ type: 'addRules' }] }],
      ['PUT', '/api/files/write', { path: workFile, content: 'MUST_NOT_WRITE' }],
      ['POST', '/api/files/delete', { path: workFile }],
      ['POST', '/api/files/watch', { path: srv.workDir }],
      ['POST', '/api/artifacts/export', { id: 'a1' }],
      ['POST', '/api/checkpoints/restore', { id: 'c1' }],
      ['PUT', '/api/settings', { theme: 'dark' }],
      ['POST', '/api/mcp/servers', { name: 'evil' }],
      ['POST', '/api/worktree', { cwd: srv.workDir, name: 'x' }],
      ['POST', '/api/git/init', { cwd: srv.workDir }],
    ];
    for (const [m, p, b] of stdBlocked) {
      const r = await httpRaw(srv.port, {
        method: m,
        path: p,
        headers: headers({ 'Content-Type': 'application/json' }),
        body: b,
      });
      assert.equal(r.status, 403, `standard 模式 ${m} ${p} 应返 403，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.code, 'TUNNEL_SCOPE_RESTRICTED', `${m} ${p} 应返 TUNNEL_SCOPE_RESTRICTED，实际 ${r.json?.code}`);
    }
    assert.equal(fs.readFileSync(workFile, 'utf8'), beforeContent, 'standard 拦截后工作区文件绝不可被篡改');
    await srv.api('POST', '/api/tunnel/stop');
  }

  // ③ readonly-approve 模式：严格 Fail-Closed，仅白名单 GET + 单次权限审批放行
  {
    const { headers } = await startQuickAndLogin({ accessProfile: 'readonly-approve', slug: 'r335-t12-ro', cfIp: '203.0.113.123' });
    const as = await httpRaw(srv.port, { method: 'GET', path: '/api/auth-status', headers: headers() });
    assert.equal(as.json?.accessProfile, 'readonly-approve');

    for (const p of ['/api/health', '/api/model', '/api/sessions', '/api/permissions/pending', `/api/files/read?path=${encodeURIComponent(workFile)}`]) {
      const r = await httpRaw(srv.port, { method: 'GET', path: p, headers: headers() });
      assert.equal(r.status, 200, `readonly-approve 白名单 GET ${p} 应放行 200，实际 ${r.status}`);
    }

    const roBlocked = [
      ['POST', '/api/chat', { message: 'hello' }],
      ['PUT', '/api/files/write', { path: workFile, content: 'NO' }],
      ['POST', '/api/permissions/respond/req-1', { decision: 'allow', always: true }],
      ['POST', '/api/permissions/respond/req-1', { decision: 'allow', authorizeDir: 'session' }],
      ['POST', '/api/permissions/respond/req-1', { decision: 'allow', updatedPermissions: [{ type: 'setMode' }] }],
    ];
    for (const [m, p, b] of roBlocked) {
      const r = await httpRaw(srv.port, {
        method: m,
        path: p,
        headers: headers({ 'Content-Type': 'application/json' }),
        body: b,
      });
      assert.equal(r.status, 403, `readonly-approve ${m} ${p} 应返 403，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.code, 'TUNNEL_SCOPE_RESTRICTED');
    }

    // 单次审批应答不得被 TUNNEL_SCOPE_RESTRICTED 拦截（交由业务层处理）
    const singleApprove = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/permissions/respond/nonexistent-req-r335',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: { decision: 'deny' },
    });
    assert.notEqual(singleApprove.json?.code, 'TUNNEL_SCOPE_RESTRICTED', '单次权限审批在 readonly-approve 模式下必须放行至业务层');
    await srv.api('POST', '/api/tunnel/stop');
  }
});

test('T13 [安全·敏感目录整树隔离、list/search 递归剪枝与本机凭据文件保护] 四大敏感目录隐藏与 FILE_READ_FORBIDDEN（S10/S13）', async () => {
  const PROBE_TOKEN = 'R335_SENSITIVE_PRUNE_MARKER_9911';
  const gnupgDir = path.join(srv.home, '.gnupg');
  const awsDir = path.join(srv.home, '.aws');
  fs.mkdirSync(gnupgDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(awsDir, { recursive: true, mode: 0o700 });

  const sensFiles = [
    path.join(srv.guiDir, 'secret-gui-probe.txt'),
    path.join(srv.sshDir, 'id_ed25519_probe'),
    path.join(gnupgDir, 'secring-probe.gpg'),
    path.join(awsDir, 'credentials'),
  ];
  for (const f of sensFiles) fs.writeFileSync(f, `${PROBE_TOKEN}\n`, { mode: 0o600 });

  // 确保两份受保护配置文件存在
  const tunnelCfgOriginal = JSON.stringify({ hostname: 'keep.example.com', token: 'r335_protected_token_value_123456' });
  const hostsCfgOriginal = JSON.stringify({ hosts: [] });
  fs.writeFileSync(srv.tunnelConfigPath, tunnelCfgOriginal, { mode: 0o600 });
  fs.writeFileSync(srv.remoteHostsPath, hostsCfgOriginal, { mode: 0o600 });

  // 在普通 workDir 中创建合法普通文件与指向敏感目录的符号链接
  const safeFile = path.join(srv.workDir, 'safe-visible-note.txt');
  fs.writeFileSync(safeFile, `${PROBE_TOKEN}_SAFE_OK\n`);
  const symSsh = path.join(srv.workDir, 'link-to-ssh');
  const symAws = path.join(srv.workDir, 'link-to-aws');
  try { fs.rmSync(symSsh, { force: true }); } catch { /* 忽略 */ }
  try { fs.rmSync(symAws, { force: true }); } catch { /* 忽略 */ }
  fs.symlinkSync(srv.sshDir, symSsh);
  fs.symlinkSync(awsDir, symAws);

  const { headers } = await startQuickAndLogin({ accessProfile: 'lan-parity', slug: 'r335-t13-sens', cfIp: '203.0.113.131' });
  try {
    // 1) 外部直接访问 4 大敏感目录（存在、不存在、软链）均返 403 LOCAL_ONLY（先于存在性探测）
    const remoteBlockedTargets = [
      ...sensFiles,
      path.join(srv.guiDir, 'nonexistent-file-r335.json'),
      path.join(srv.sshDir, 'nonexistent-key-r335'),
      path.join(gnupgDir, 'nonexistent-gpg-r335'),
      path.join(awsDir, 'nonexistent-aws-r335'),
      path.join(symSsh, 'id_ed25519_probe'),
      path.join(symAws, 'credentials'),
    ];
    for (const target of remoteBlockedTargets) {
      const r = await httpRaw(srv.port, {
        method: 'GET',
        path: `/api/files/read?path=${encodeURIComponent(target)}`,
        headers: headers(),
      });
      assert.equal(r.status, 403, `外部读敏感路径 ${target} 必须返 403 LOCAL_ONLY，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.code, 'LOCAL_ONLY');

      const w = await httpRaw(srv.port, {
        method: 'PUT',
        path: '/api/files/write',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: { path: target, content: 'overwrite' },
      });
      assert.equal(w.status, 403, `外部写敏感路径 ${target} 必须返 403 LOCAL_ONLY，实际 ${w.status}`);
      assert.equal(w.json?.code, 'LOCAL_ONLY');
    }

    // 2) 外部列目录 /api/files/list 完全隐藏 4 敏感目录及指向它们的符号链接
    const listHome = await httpRaw(srv.port, {
      method: 'GET',
      path: `/api/files/list?path=${encodeURIComponent(srv.home)}`,
      headers: headers(),
    });
    assert.equal(listHome.status, 200, `外部 list HOME 应返 200，实际 ${listHome.status}: ${listHome.text}`);
    for (const hidden of ['.claude-gui', '.ssh', '.gnupg', '.aws']) {
      assert.equal(listHome.text.includes(hidden), false, `外部 /api/files/list(HOME) 必须隐藏 ${hidden}`);
    }

    const listWork = await httpRaw(srv.port, {
      method: 'GET',
      path: `/api/files/list?path=${encodeURIComponent(srv.workDir)}`,
      headers: headers(),
    });
    assert.equal(listWork.status, 200);
    assert.equal(listWork.text.includes('safe-visible-note.txt'), true, '普通文件应可见');
    assert.equal(listWork.text.includes('link-to-ssh'), false, '指向 ~/.ssh 的符号链接必须被剪枝隐藏');
    assert.equal(listWork.text.includes('link-to-aws'), false, '指向 ~/.aws 的符号链接必须被剪枝隐藏');

    // 3) 外部搜索 /api/files/search 递归剪枝：隐藏 4 敏感目录与软链，但普通文件可搜到
    const searchHome = await httpRaw(srv.port, {
      method: 'GET',
      path: `/api/files/search?cwd=${encodeURIComponent(srv.home)}&q=${encodeURIComponent('probe')}`,
      headers: headers(),
    });
    assert.equal(searchHome.status, 200);
    for (const leak of ['.claude-gui', '.ssh', '.gnupg', '.aws', 'secret-gui-probe', 'id_ed25519_probe', 'secring-probe']) {
      assert.equal(searchHome.text.includes(leak), false, `外部 /api/files/search 绝不可泄露敏感路径 ${leak}`);
    }

    const searchSafe = await httpRaw(srv.port, {
      method: 'GET',
      path: `/api/files/search?cwd=${encodeURIComponent(srv.workDir)}&q=safe-visible-note`,
      headers: headers(),
    });
    assert.equal(searchSafe.status, 200);
    assert.equal(searchSafe.text.includes('safe-visible-note.txt'), true, '普通工作区文件应正常被搜索命中');
    assert.equal(searchSafe.text.includes('link-to-ssh'), false);

    // 4) 本机请求通过通用文件读写删端点访问两份受保护配置文件 → 403 FILE_READ_FORBIDDEN / 403，且文件完好
    for (const protectedPath of [srv.tunnelConfigPath, srv.remoteHostsPath]) {
      const localRead = await srv.api('GET', `/api/files/read?path=${encodeURIComponent(protectedPath)}`);
      assert.equal(localRead.status, 403, `本机通用读 ${protectedPath} 应返 403，实际 ${localRead.status}`);
      assert.equal(localRead.json?.code, 'FILE_READ_FORBIDDEN');

      const localWrite = await srv.api('PUT', '/api/files/write', { path: protectedPath, content: 'tampered' });
      assert.equal(localWrite.status, 403, `本机通用写 ${protectedPath} 应返 403，实际 ${localWrite.status}`);

      const localDel = await srv.api('POST', '/api/files/delete', { path: protectedPath });
      assert.equal(localDel.status, 403, `本机通用删 ${protectedPath} 应返 403，实际 ${localDel.status}`);
    }
    assert.equal(fs.readFileSync(srv.tunnelConfigPath, 'utf8'), tunnelCfgOriginal);
    assert.equal(fs.readFileSync(srv.remoteHostsPath, 'utf8'), hostsCfgOriginal);

    // 本机搜索过滤受保护凭据文件
    const localSearch = await srv.api('GET', `/api/files/search?cwd=${encodeURIComponent(srv.guiDir)}&q=tunnel-config`);
    assert.equal(localSearch.status, 200);
    assert.equal(localSearch.text.includes('tunnel-config.json'), false, '本机文件搜索应过滤受保护凭据文件');
  } finally {
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    await srv.api('DELETE', '/api/tunnel/named-config').catch(() => {});
  }
});

test('T14 [回归·历史静态外置隧道与局域网兼容 + 共存优先序] 30 天会话不回归、动态域名优先强约束与 LAN 防换桶（§1.2/S7/S19）', async () => {
  const staticHost = 'static-legacy-r335.example.com';
  const compatSrv = await startIsolatedServer({ tag: 't14-compat', host: LAN_IP ? '0.0.0.0' : '127.0.0.1' });
  try {
    const pwd = await setStrongTunnelPassword(compatSrv, 'R335!CompatPass#2026');
    // 在 network.json 保留其他字段并写入历史静态 tunnelHostname
    let netCfg = {};
    try { netCfg = JSON.parse(fs.readFileSync(compatSrv.networkConfigPath, 'utf8')); } catch { netCfg = {}; }
    netCfg.tunnelHostname = staticHost;
    fs.writeFileSync(compatSrv.networkConfigPath, `${JSON.stringify(netCfg, null, 2)}\n`, { mode: 0o600 });

    // 1) 未启动态隧道时，历史静态外置隧道保持 30 天会话与兼容性，但仍受 LOCAL_ONLY 与终端硬隔离
    const stLg = await tunnelLogin(compatSrv.port, staticHost, pwd, { cfIp: '203.0.113.141' });
    assert.equal(stLg.status, 200, `历史静态隧道登录应返 200，实际 ${stLg.status}: ${stLg.text}`);
    assert.equal(stLg.cookie.maxAge, 2592000, `历史静态隧道应保持 30 天会话(2592000)，实际 ${stLg.cookie.maxAge}`);

    const stAuth = await httpRaw(compatSrv.port, {
      method: 'GET',
      path: '/api/auth-status',
      headers: tunnelHeaders(staticHost, { cfIp: '203.0.113.141', cookie: stLg.cookie.pair }),
    });
    assert.equal(stAuth.status, 200);
    assert.equal(stAuth.json?.viaTunnel, true);
    assert.equal(stAuth.json?.accessProfile, null, '历史静态隧道下 accessProfile 应为 null');

    // 历史静态隧道访问绝对 LOCAL_ONLY 与终端端点仍返 403 LOCAL_ONLY
    for (const ep of ['/api/tunnel/status', '/api/remote-hosts', '/api/terminal/status']) {
      const r = await httpRaw(compatSrv.port, {
        method: 'GET',
        path: ep,
        headers: tunnelHeaders(staticHost, { cfIp: '203.0.113.141', cookie: stLg.cookie.pair }),
      });
      assert.equal(r.status, 403, `历史静态隧道访问 ${ep} 应返 403 LOCAL_ONLY，实际 ${r.status}`);
      assert.equal(r.json?.code, 'LOCAL_ONLY');
    }

    // 2) 共存优先序：配置并启动同域名的动态托管命名隧道（readonly-approve），命中活跃托管域名严格执行动态约束
    const putNamed = await compatSrv.api('PUT', '/api/tunnel/named-config', {
      hostname: staticHost,
      token: 'eyJhIjoiUjMzNV9DT0VYSVNUX1RPS0VOXzEyMzQ1Njc4OTAiLCJ0IjoiOTk5In0=',
    });
    assert.equal(putNamed.status, 200);
    compatSrv.setFakeCfState({ mode: 'named-ok' });
    const startNamed = await compatSrv.api('POST', '/api/tunnel/start', {
      mode: 'named',
      accessProfile: 'readonly-approve',
    });
    assert.equal(startNamed.status, 200);

    const dynLg = await tunnelLogin(compatSrv.port, staticHost, pwd, { cfIp: '203.0.113.142' });
    assert.equal(dynLg.status, 200);
    assert.ok(dynLg.cookie.maxAge > 0 && dynLg.cookie.maxAge <= 86400, `共存时活跃托管域名须优先执行 24h 短期会话，实际 ${dynLg.cookie.maxAge}`);

    const dynAuth = await httpRaw(compatSrv.port, {
      method: 'GET',
      path: '/api/auth-status',
      headers: tunnelHeaders(staticHost, { cfIp: '203.0.113.142', cookie: dynLg.cookie.pair }),
    });
    assert.equal(dynAuth.json?.accessProfile, 'readonly-approve', '共存时活跃托管域名须优先执行动态 accessProfile');

    const dynNoOriginWs = await wsHandshakeAttempt(compatSrv.port, {
      headers: tunnelHeaders(staticHost, { cfIp: '203.0.113.142', cookie: dynLg.cookie.pair, origin: null }),
    });
    assert.equal(dynNoOriginWs.upgraded, false, '共存时活跃托管域名 WS 须优先执行强 Origin 校验');
    await compatSrv.api('POST', '/api/tunnel/stop');

    // 3) 若本机有 LAN IP：验证局域网 30 天会话兼容、LOCAL_ONLY 隔离与伪造 CF 头不换桶（S7/S19）
    if (LAN_IP) {
      const lanLg = await httpRaw(compatSrv.port, {
        target: LAN_IP,
        method: 'POST',
        path: '/api/login',
        headers: { 'Content-Type': 'application/json' },
        body: { password: pwd },
      });
      assert.equal(lanLg.status, 200);
      const lanCookie = (Array.isArray(lanLg.headers['set-cookie']) ? lanLg.headers['set-cookie'][0] : lanLg.headers['set-cookie']) || '';
      assert.match(lanCookie, /Max-Age=2592000/i, '局域网登录应保持 30 天会话兼容');
      const cookiePair = (lanCookie.match(/^([^;]+)/) || [])[1];

      const lanLo = await httpRaw(compatSrv.port, {
        target: LAN_IP,
        method: 'GET',
        path: '/api/tunnel/status',
        headers: { Cookie: cookiePair },
      });
      assert.equal(lanLo.status, 403);
      assert.equal(lanLo.json?.code, 'LOCAL_ONLY');

      // 伪造 CF-Ray + 随机 CF-Connecting-IP 无法换桶：连错 5 次后第 6 次必 429
      for (let i = 1; i <= 5; i += 1) {
        const r = await httpRaw(compatSrv.port, {
          target: LAN_IP,
          method: 'POST',
          path: '/api/login',
          headers: {
            'Content-Type': 'application/json',
            'CF-Ray': `lan-forged-${i}`,
            'CF-Connecting-IP': `198.51.100.${200 + i}`,
          },
          body: { password: 'WrongLanPass!99' },
        });
        assert.equal(r.status, 401, `LAN 伪造 CF 头第 ${i} 次错密应 401`);
      }
      const lan6 = await httpRaw(compatSrv.port, {
        target: LAN_IP,
        method: 'POST',
        path: '/api/login',
        headers: {
          'Content-Type': 'application/json',
          'CF-Ray': 'lan-forged-6',
          'CF-Connecting-IP': '198.51.100.250',
        },
        body: { password: 'WrongLanPass!99' },
      });
      assert.equal(lan6.status, 429, 'LAN 伪造随机 CF-Connecting-IP 不得换桶绕过限速');
    }
  } finally {
    await compatSrv.stop();
  }
});
