// r345-side-branch-sessions 纯黑盒 API 验收（三）：T26–T27（覆盖 B26、B27）
// 严格输入白名单、路径穿越/越区/软链/原型污染拦截，以及未认证/跨站/公网托管隧道分级门禁
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  newUuid,
  httpRaw,
  tunnelHeaders,
  parseAuthCookie,
  assertSanitizedError,
} from './helpers/harness.mjs';

const srv = await startIsolatedServer({ tag: 'api-security', enableFakeCloudflared: true });
after(async () => { await srv.stop(); });

test('T26 [B26] 非法参数、未知键、路径穿越、越区摘要、非法 model、软链伪造与原型污染全部稳定拦截且零路径/堆栈泄露', async () => {
  const wsA = srv.createWorkspace('b26a');
  const wsB = srv.createWorkspace('b26b');
  const parent = srv.seedSession(wsA, { title: 'B26安全验证主会话' });
  const bRes = await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: wsA.hash, title: 'B26合法支线' });
  assert.equal(bRes.status, 200);
  const bSid = bRes.json.sessionId;

  // 1) GET /api/side-branches 非法 query -> 400 SIDE_BRANCH_INVALID_INPUT
  for (const qs of ['?parentSessionId=not-a-uuid', '?projectHash=../../etc', '?projectHash=bad%5Cpath']) {
    const r = await srv.api('GET', `/api/side-branches${qs}`);
    assert.equal(r.status, 400, `GET ${qs} 应返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.ok, false);
    assert.equal(r.json?.code, 'SIDE_BRANCH_INVALID_INPUT');
    assertSanitizedError(r, srv.home, `GET ${qs}`);
  }

  // 2) POST /api/side-branches 各类非法入参与未知键 -> 400 SIDE_BRANCH_INVALID_INPUT
  const badPosts = [
    ['未知额外键', { parentSessionId: parent.sid, projectHash: wsA.hash, extraKey: 1 }],
    ['非法 UUID', { parentSessionId: 'not-uuid', projectHash: wsA.hash }],
    ['路径穿越 projectHash ..', { parentSessionId: parent.sid, projectHash: '../../etc' }],
    ['含反斜杠 projectHash', { parentSessionId: parent.sid, projectHash: 'foo\\bar' }],
    ['含控制字符 projectHash', { parentSessionId: parent.sid, projectHash: 'abc\u0000def' }],
    ['upToUuid 为空串', { parentSessionId: parent.sid, projectHash: wsA.hash, upToUuid: '' }],
    ['upToUuid 非字符串', { parentSessionId: parent.sid, projectHash: wsA.hash, upToUuid: 12345 }],
    ['upToUuid 非法 UUID', { parentSessionId: parent.sid, projectHash: wsA.hash, upToUuid: 'bad-anchor' }],
    ['title 非字符串', { parentSessionId: parent.sid, projectHash: wsA.hash, title: 999 }],
    ['title 超 200 字符', { parentSessionId: parent.sid, projectHash: wsA.hash, title: '长'.repeat(201) }],
    ['notifyParent 非布尔', { parentSessionId: parent.sid, projectHash: wsA.hash, notifyParent: 'true' }],
    ['noTools 非布尔', { parentSessionId: parent.sid, projectHash: wsA.hash, noTools: 1 }],
  ];
  for (const [label, body] of badPosts) {
    const r = await srv.api('POST', '/api/side-branches', body);
    assert.equal(r.status, 400, `POST (${label}) 应返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.ok, false);
    assert.equal(r.json?.code, 'SIDE_BRANCH_INVALID_INPUT');
    assertSanitizedError(r, srv.home, `POST (${label})`);
  }

  // 3) 原型污染原始 JSON 键 __proto__ / constructor -> 400 且不污染全局 Object.prototype
  const protoPayload = `{"parentSessionId":"${parent.sid}","projectHash":"${wsA.hash}","__proto__":{"r345Polluted":true}}`;
  const rProto = await srv.api('POST', '/api/side-branches', protoPayload);
  assert.equal(rProto.status, 400, `__proto__ 键应返 400，实际 ${rProto.status}: ${rProto.text}`);
  assert.equal(rProto.json?.code, 'SIDE_BRANCH_INVALID_INPUT');
  assert.equal(({}).r345Polluted, undefined, '全局 Object.prototype 不得被污染');

  // 4) PATCH /api/side-branches/:sid 空体、未知键、非布尔、非支线 ID -> 400 / 404
  const badPatches = [
    ['空对象', {}],
    ['未知键', { notifyParent: true, rogue: 1 }],
    ['notifyParent 非布尔', { notifyParent: 'yes' }],
    ['noTools 非布尔', { noTools: 0 }],
  ];
  for (const [label, body] of badPatches) {
    const r = await srv.api('PATCH', `/api/side-branches/${bSid}`, body);
    assert.equal(r.status, 400, `PATCH (${label}) 应返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.code, 'SIDE_BRANCH_INVALID_INPUT');
    assertSanitizedError(r, srv.home, `PATCH (${label})`);
  }
  const rPatchBadSid = await srv.api('PATCH', '/api/side-branches/not-a-uuid', { noTools: true });
  assert.equal(rPatchBadSid.status, 400);
  assert.equal(rPatchBadSid.json?.code, 'SIDE_BRANCH_INVALID_INPUT');

  const rPatchNonBranch = await srv.api('PATCH', `/api/side-branches/${parent.sid}`, { noTools: true });
  assert.equal(rPatchNonBranch.status, 404, `对非支线普通会话 PATCH 应返 404: ${rPatchNonBranch.text}`);
  assert.equal(rPatchNonBranch.json?.code, 'SIDE_BRANCH_NOT_FOUND');

  // 5) POST /api/side-branches/:sid/summarize 越区 projectHash (404)、非法 model (400)、未知键 (400)
  const rCrossWs = await srv.api('POST', `/api/side-branches/${bSid}/summarize`, { projectHash: wsB.hash });
  assert.equal(rCrossWs.status, 404, `跨工作区错配 summarize 应返 404，实际 ${rCrossWs.status}: ${rCrossWs.text}`);
  assertSanitizedError(rCrossWs, srv.home, 'summarize cross-ws');

  const badModels = [
    ['空串', ''],
    ['纯空白', '   '],
    ['仅 [1m]', '[1m]'],
    ['双 [1m] 后缀', 'claude-sonnet-4-6[1m][1m]'],
    ['短横开头', '-claude-sonnet'],
    ['含命令元字符 ;', 'claude-sonnet;id'],
    ['含空格与管道', 'claude | cat'],
    ['数字非字符串', 42],
  ];
  for (const [label, model] of badModels) {
    const r = await srv.api('POST', `/api/side-branches/${bSid}/summarize`, { projectHash: wsA.hash, model });
    assert.equal(r.status, 400, `summarize 非法 model (${label}) 应返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.code, 'SIDE_BRANCH_INVALID_INPUT');
    assertSanitizedError(r, srv.home, `summarize model (${label})`);
  }
  const rSumExtra = await srv.api('POST', `/api/side-branches/${bSid}/summarize`, { projectHash: wsA.hash, unknown: true });
  assert.equal(rSumExtra.status, 400);
  assert.equal(rSumExtra.json?.code, 'SIDE_BRANCH_INVALID_INPUT');

  // 合法带单个 [1m] 后缀的模型名允许放行（返 200）
  const rSumOk = await srv.api('POST', `/api/side-branches/${bSid}/summarize`, { projectHash: wsA.hash, model: 'claude-sonnet-4-6[1m]' });
  assert.equal(rSumOk.status, 200, `合法 model 带单个 [1m] 应返 200，实际 ${rSumOk.status}: ${rSumOk.text}`);

  // 6) 符号链接伪造会话 .jsonl 文件 -> 拒绝返 404 且绝不读取目标敏感文件
  if (process.platform !== 'win32') {
    const outsideSecret = path.join(srv.home, 'secret-outside.jsonl');
    const secLine = JSON.stringify({ sessionId: newUuid(), type: 'user', uuid: newUuid(), parentUuid: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'TOP_SECRET_OUTSIDE_FILE_R345' } });
    fs.writeFileSync(outsideSecret, `${secLine}\n`, { mode: 0o600 });
    const fakeSid = newUuid();
    fs.symlinkSync(outsideSecret, path.join(wsA.pDir, `${fakeSid}.jsonl`));
    const rSym = await srv.api('POST', '/api/side-branches', { parentSessionId: fakeSid, projectHash: wsA.hash });
    assert.equal(rSym.status, 404, `符号链接伪造会话文件必须被拒返 404，实际 ${rSym.status}: ${rSym.text}`);
    assert.ok(!rSym.text.includes('TOP_SECRET_OUTSIDE_FILE_R345'), '严禁泄露软链目标文件内容');
    assertSanitizedError(rSym, srv.home, 'symlink session');
  }
});

test('T27 [B27] 设密环境未认证远端 401、跨站 403、公网托管隧道 readonly-approve 与 standard 分级门禁', async () => {
  const ws = srv.createWorkspace('b27');
  const parent = srv.seedSession(ws, { title: 'B27隧道门禁主会话' });
  const localBranch = (await srv.api('POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash, title: 'B27初始支线' })).json.sessionId;

  const STRONG_PWD = 'R345!TunnelGate#2026';
  const setPwd = await srv.api('POST', '/api/tunnel/password', { password: STRONG_PWD, revokeExistingSessions: true });
  assert.equal(setPwd.status, 200, `前置设置强口令应返 200: ${setPwd.text}`);

  async function startTunnelAndLogin(accessProfile, slug, cfIp) {
    await srv.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
    srv.setFakeCfState({ mode: 'quick-ok', slug });
    const st = await srv.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile });
    assert.equal(st.status, 200, `启动 ${accessProfile} 隧道应返 200: ${st.text}`);
    const hostname = st.json.status.hostname;
    const lg = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/login',
      headers: tunnelHeaders(hostname, { cfIp }),
      body: { password: STRONG_PWD },
    });
    assert.equal(lg.status, 200, `隧道登录应返 200: ${lg.text}`);
    const cookie = parseAuthCookie(lg.headers);
    assert.ok(cookie, '隧道登录须返回会话 Cookie');
    return { hostname, cookie };
  }

  try {
    // ①②③ readonly-approve 模式下验证未认证 401、跨站 403、GET 放行 200、写接口 403 TUNNEL_SCOPE_RESTRICTED
    const ro = await startTunnelAndLogin('readonly-approve', 'r345-ro-gate', '203.0.113.201');

    // 未认证远端请求 -> 401
    const unauthGet = await httpRaw(srv.port, {
      method: 'GET',
      path: '/api/side-branches',
      headers: tunnelHeaders(ro.hostname, { cfIp: '203.0.113.201', cookie: null }),
    });
    assert.equal(unauthGet.status, 401, `未认证远端 GET 应返 401，实际 ${unauthGet.status}`);

    const unauthPost = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/side-branches',
      headers: tunnelHeaders(ro.hostname, { cfIp: '203.0.113.201', cookie: null }),
      body: { parentSessionId: parent.sid, projectHash: ws.hash },
    });
    assert.equal(unauthPost.status, 401, `未认证远端 POST 应返 401，实际 ${unauthPost.status}`);

    // 跨站 Origin 与 Sec-Fetch-Site: cross-site -> 403
    const crossOrigin = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/side-branches',
      headers: tunnelHeaders(ro.hostname, { cfIp: '203.0.113.201', cookie: ro.cookie, origin: 'https://evil.attacker.invalid' }),
      body: { parentSessionId: parent.sid, projectHash: ws.hash },
    });
    assert.equal(crossOrigin.status, 403, `跨站 Origin 请求应返 403，实际 ${crossOrigin.status}`);

    const crossFetch = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/side-branches',
      headers: tunnelHeaders(ro.hostname, { cfIp: '203.0.113.201', cookie: ro.cookie, origin: null, extra: { 'Sec-Fetch-Site': 'cross-site' } }),
      body: { parentSessionId: parent.sid, projectHash: ws.hash },
    });
    assert.equal(crossFetch.status, 403, `Sec-Fetch-Site: cross-site 应返 403，实际 ${crossFetch.status}`);

    // readonly-approve: GET /api/side-branches 放行 200
    const roGet = await httpRaw(srv.port, {
      method: 'GET',
      path: '/api/side-branches',
      headers: tunnelHeaders(ro.hostname, { cfIp: '203.0.113.201', cookie: ro.cookie }),
    });
    assert.equal(roGet.status, 200, `readonly-approve GET /api/side-branches 应放行 200，实际 ${roGet.status}: ${roGet.text}`);
    assert.ok(roGet.json?.branches?.[localBranch]);

    // readonly-approve: 所有 POST / PATCH 写接口一律 403 TUNNEL_SCOPE_RESTRICTED
    const roWrites = [
      ['POST', '/api/side-branches', { parentSessionId: parent.sid, projectHash: ws.hash }],
      ['PATCH', `/api/side-branches/${localBranch}`, { noTools: true }],
      ['POST', `/api/side-branches/${localBranch}/summarize`, { projectHash: ws.hash }],
    ];
    for (const [m, p, b] of roWrites) {
      const r = await httpRaw(srv.port, {
        method: m,
        path: p,
        headers: tunnelHeaders(ro.hostname, { cfIp: '203.0.113.201', cookie: ro.cookie }),
        body: b,
      });
      assert.equal(r.status, 403, `readonly-approve ${m} ${p} 应返 403，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.code, 'TUNNEL_SCOPE_RESTRICTED');
    }

    // ④ standard 模式：允许创建支线与收紧 noTools (false -> true)，严禁放宽 noTools (true -> false) 与改跨会话开关/删会话
    const std = await startTunnelAndLogin('standard', 'r345-std-gate', '203.0.113.202');
    const stdHdr = () => tunnelHeaders(std.hostname, { cfIp: '203.0.113.202', cookie: std.cookie });

    const stdCreate = await httpRaw(srv.port, {
      method: 'POST',
      path: '/api/side-branches',
      headers: stdHdr(),
      body: { parentSessionId: parent.sid, projectHash: ws.hash, title: 'Standard新建支线' },
    });
    assert.equal(stdCreate.status, 200, `standard 模式创建支线应放行 200，实际 ${stdCreate.status}: ${stdCreate.text}`);
    const stdSid = stdCreate.json.sessionId;

    // 收紧 noTools: false -> true 放行 200
    const stdTighten = await httpRaw(srv.port, {
      method: 'PATCH',
      path: `/api/side-branches/${stdSid}`,
      headers: stdHdr(),
      body: { noTools: true },
    });
    assert.equal(stdTighten.status, 200, `standard 模式收紧 noTools->true 应放行 200，实际 ${stdTighten.status}: ${stdTighten.text}`);
    assert.equal(stdTighten.json?.branch?.noTools, true);

    // 尝试放宽 noTools: true -> false -> 403 TUNNEL_SCOPE_RESTRICTED
    const stdWiden = await httpRaw(srv.port, {
      method: 'PATCH',
      path: `/api/side-branches/${stdSid}`,
      headers: stdHdr(),
      body: { noTools: false },
    });
    assert.equal(stdWiden.status, 403, `standard 模式放宽 noTools->false 必须拒 403，实际 ${stdWiden.status}: ${stdWiden.text}`);
    assert.equal(stdWiden.json?.code, 'TUNNEL_SCOPE_RESTRICTED');

    // 尝试修改全局跨会话开关或删除会话 -> 403 TUNNEL_SCOPE_RESTRICTED
    const stdXsCfg = await httpRaw(srv.port, {
      method: 'PUT',
      path: '/api/xsession/config',
      headers: stdHdr(),
      body: { enabled: true },
    });
    assert.equal(stdXsCfg.status, 403, `standard 模式修改全局跨会话开关必须拒 403，实际 ${stdXsCfg.status}: ${stdXsCfg.text}`);
    assert.equal(stdXsCfg.json?.code, 'TUNNEL_SCOPE_RESTRICTED');

    const stdDel = await httpRaw(srv.port, {
      method: 'DELETE',
      path: `/api/sessions/${stdSid}?projectHash=${encodeURIComponent(ws.hash)}`,
      headers: stdHdr(),
    });
    assert.equal(stdDel.status, 403, `standard 模式删除会话必须拒 403，实际 ${stdDel.status}: ${stdDel.text}`);
    assert.equal(stdDel.json?.code, 'TUNNEL_SCOPE_RESTRICTED');
  } finally {
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});
