// r331 黑盒验收 · 第一段 A：控制接口校验优先级、协议/主机/端口/门禁、换源隔离与状态契约（T01–T05）
// 依据：.devflow/r331-embedded-web-preview-picker-接口.md（§1.1–§1.3, S1–S5, S14）
// 零内部模块导入，仅通过公开 HTTP 端口与外部本地测试桩验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROTECTED_PORT_LIST,
  assertJsonError,
  assertNoStore,
  canConnectTcp,
  isIpv6LoopbackAvailable,
  parseProxyOrigin,
  rawHttpRequest,
  sleep,
  startIsolatedServer,
} from './helpers/harness.mjs';
import { startTargetSiteStub } from './helpers/target-site-stub.mjs';

const HEX64_RE = /^[0-9a-f]{64}$/;

let srv;
let target;

test.before(async () => {
  srv = await startIsolatedServer({ tag: 'api01' });
  target = await startTargetSiteStub({ host: '127.0.0.1', appPort: srv.port });
});

test.after(async () => {
  if (target) await target.close();
  if (srv) await srv.stop();
});

test('T01 [§1.1, S1] 危险协议拦截、畸形/超长/控制字符格式校验与正向大小写/路径@归一化', async () => {
  // 1. 全部非 http 协议（含无 :// 协议）一律返 400 PREVIEW_URL_FORBIDDEN
  const forbiddenProtocols = [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    `https://localhost:${target.port}`,
    'ftp://127.0.0.1:21',
    `ws://localhost:${target.port}`,
    `wss://localhost:${target.port}`,
    'blob:http://localhost/1',
    'about:blank',
  ];
  for (const url of forbiddenProtocols) {
    const res = await srv.api('POST', '/api/web-preview/session', { json: { url } });
    assertJsonError(res, 400, 'PREVIEW_URL_FORBIDDEN', `协议拦截 ${url}`);
  }

  // 2. 畸形结构、空值、非字符串、非对象 JSON、超 2048 字节、控制字符与畸形 JSON 一律返 400 PREVIEW_INVALID_INPUT
  const invalidBodies = [
    { label: 'http:foo 缺双斜杠', json: { url: 'http:foo' } },
    { label: 'http:/// 空 authority', json: { url: 'http:///' } },
    { label: '无协议前缀', json: { url: `localhost:${target.port}` } },
    { label: '空字符串', json: { url: '' } },
    { label: '纯空白', json: { url: '   \t ' } },
    { label: '非字符串数字', json: { url: 12345 } },
    { label: '缺失 url 字段', json: {} },
    { label: '数组请求体', json: [`http://localhost:${target.port}`] },
    { label: 'null 请求体', json: null },
    { label: '超 2048 字节 URL', json: { url: `http://localhost:${target.port}/${'a'.repeat(2050)}` } },
    { label: '含换行控制字符', json: { url: `http://localhost:${target.port}/a\nb` } },
    { label: '含回车控制字符', json: { url: `http://localhost:${target.port}/a\rb` } },
    { label: '含 NUL 控制字符', json: { url: `http://localhost:${target.port}/a\x00b` } },
    { label: '含 DEL(0x7F)', json: { url: `http://localhost:${target.port}/a\x7fb` } },
  ];
  for (const item of invalidBodies) {
    const res = await srv.api('POST', '/api/web-preview/session', { json: item.json });
    assertJsonError(res, 400, 'PREVIEW_INVALID_INPUT', item.label);
  }

  const badJsonRes = await srv.api('POST', '/api/web-preview/session', {
    headers: { 'Content-Type': 'application/json' },
    body: '{"url": "http://localhost:5173"',
  });
  assertJsonError(badJsonRes, 400, 'PREVIEW_INVALID_INPUT', '畸形截断 JSON');

  // 3. 正向对照：路径含 @ 与 hash 片段保留
  const ok1 = await srv.api('POST', '/api/web-preview/session', {
    json: { url: `  http://localhost:${target.port}/@vite/client?tab=1#hero  ` },
  });
  assert.equal(ok1.status, 200, `正向路径@应返 200，实际 ${ok1.status}: ${ok1.text}`);
  assertNoStore(ok1, '正向建连响应');
  assert.equal(ok1.json.ok, true);
  assert.match(ok1.json.sessionId, HEX64_RE, 'sessionId 须为 64 位十六进制');
  assert.match(ok1.json.pickerNonce, HEX64_RE, 'pickerNonce 须为 64 位十六进制');
  assert.match(ok1.json.controlNonce, HEX64_RE, 'controlNonce 须为 64 位十六进制');
  assert.notEqual(ok1.json.pickerNonce, ok1.json.controlNonce, 'pickerNonce 与 controlNonce 必须严格互异');
  assert.equal(ok1.json.targetOrigin, `http://localhost:${target.port}`);
  assert.equal(ok1.json.initialPath, '/@vite/client?tab=1#hero');
  assert.equal(ok1.json.targetUrl, `http://localhost:${target.port}/@vite/client?tab=1#hero`);
  assert.equal(ok1.json.entryUrl, `${ok1.json.proxyOrigin}/@vite/client?tab=1#hero`);

  // 4. 正向对照：大写协议与主机名自动归一化，空路径补 /
  const ok2 = await srv.api('POST', '/api/web-preview/session', {
    json: { url: `HTTP://LOCALHOST:${target.port}` },
  });
  assert.equal(ok2.status, 200, `大写 HTTP://LOCALHOST 应返 200，实际 ${ok2.status}: ${ok2.text}`);
  assert.equal(ok2.json.targetOrigin, `http://localhost:${target.port}`);
  assert.equal(ok2.json.initialPath, '/');
  assert.equal(ok2.json.targetUrl, `http://localhost:${target.port}/`);
  assert.equal(ok2.json.entryUrl, `${ok2.json.proxyOrigin}/`);

  // 清理会话
  await srv.api('DELETE', '/api/web-preview/session');
});

test('T02 [§1.1, S2] 非回环主机名、authority 混淆与整数/八进制/IPv4-mapped IP 变体全拒绝', async () => {
  const forbiddenHosts = [
    'http://example.com',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1:3000',
    'http://172.16.0.1:3000',
    'http://192.168.1.1:8080',
    'http://0.0.0.0:3000',
    'http://127.0.0.2:3000',
    'http://127.1:3000',
    'http://0177.0.0.1:3000',
    'http://0x7f000001:3000',
    'http://2130706433:3000',
    'http://[::ffff:127.0.0.1]:3000',
    'http://localhost.:3000',
    'http://user:pass@localhost:3000',
    'http://localhost\\@evil.com:3000',
    'http://evil.local:3000',
  ];
  for (const url of forbiddenHosts) {
    const res = await srv.api('POST', '/api/web-preview/session', { json: { url } });
    assertJsonError(res, 400, 'PREVIEW_URL_FORBIDDEN', `非回环/混淆拒绝 ${url}`);
  }

  // 正向对照：路径与查询串内的 @ 正常放行
  const ok = await srv.api('POST', '/api/web-preview/session', {
    json: { url: `http://127.0.0.1:${target.port}/@user/profile?email=a@b.com#top` },
  });
  assert.equal(ok.status, 200, `路径与查询串含 @ 应放行，实际 ${ok.status}: ${ok.text}`);
  assert.equal(ok.json.initialPath, '/@user/profile?email=a@b.com#top');
  await srv.api('DELETE', '/api/web-preview/session');
});

test('T03 [§1.1, S3] 端口格式/范围校验、80 端口归一化与受保护端口硬拦截（失败不破坏活跃会话）', async () => {
  // 1. 非法与特权端口 -> 400 PREVIEW_PORT_FORBIDDEN
  const badPorts = [
    'http://localhost:0/',
    'http://localhost:65536/',
    'http://localhost:/',
    'http://localhost:080/',
    'http://localhost:05173/',
    'http://localhost:+5173/',
    'http://localhost:-80/',
    'http://localhost:abc/',
    'http://localhost:1/',
    'http://localhost:22/',
    'http://localhost:79/',
    'http://localhost:81/',
    'http://localhost:445/',
    'http://localhost:999/',
    'http://localhost:1023/',
  ];
  for (const url of badPorts) {
    const res = await srv.api('POST', '/api/web-preview/session', { json: { url } });
    assertJsonError(res, 400, 'PREVIEW_PORT_FORBIDDEN', `非法/特权端口 ${url}`);
  }

  // 2. 合法端口 80（非自身/父页受保护端口）放行且 targetOrigin 省略 :80
  const ok80Default = await srv.api('POST', '/api/web-preview/session', {
    json: { url: 'http://localhost/home' },
  });
  assert.equal(ok80Default.status, 200, `默认 80 端口应放行，实际 ${ok80Default.status}: ${ok80Default.text}`);
  assert.equal(ok80Default.json.targetOrigin, 'http://localhost', '80 端口时 targetOrigin 须省略 :80');
  assert.equal(ok80Default.json.targetUrl, 'http://localhost/home');

  const ok80Explicit = await srv.api('POST', '/api/web-preview/session', {
    json: { url: 'http://127.0.0.1:80/docs' },
  });
  assert.equal(ok80Explicit.status, 200, `显式 :80 应放行，实际 ${ok80Explicit.status}: ${ok80Explicit.text}`);
  assert.equal(ok80Explicit.json.targetOrigin, 'http://127.0.0.1', '显式 :80 时 targetOrigin 须省略 :80');

  // 3. 先建立一个活跃会话，记录当前代理端口，再逐一验证全部受保护端口返 403 PREVIEW_PROTECTED_PORT
  const active = await srv.api('POST', '/api/web-preview/session', {
    json: { url: target.localhostOrigin },
  });
  assert.equal(active.status, 200);
  const activeSid = active.json.sessionId;
  const activeProxyPort = parseProxyOrigin(active.json.proxyOrigin).port;

  const protectedTargets = [
    srv.port,          // 应用自身端口与当前冻结父页端口
    activeProxyPort,   // 当前活跃预览代理端口
    ...PROTECTED_PORT_LIST,
  ];
  for (const p of protectedTargets) {
    const res = await srv.api('POST', '/api/web-preview/session', {
      json: { url: `http://127.0.0.1:${p}/` },
    });
    assertJsonError(res, 403, 'PREVIEW_PROTECTED_PORT', `受保护端口 ${p}`);
  }

  // 4. 失败的受保护端口请求绝不能破坏已有活跃会话
  const st = await srv.api('GET', `/api/web-preview/status?sessionId=${activeSid}`);
  assert.equal(st.status, 200);
  assert.equal(st.json.active, true, '受保护端口拦截后原活跃会话必须保持存活');
  assert.equal(st.json.matchesSession, true);

  await srv.api('DELETE', '/api/web-preview/session');
});

test('T04 [§1.1–§1.3, S4] 应用级门禁顺序、隧道头 PREVIEW_LOCAL_ONLY 优先级、415/413 与非 UTF-8 异常体', async () => {
  // 1. 应用级门禁：外部 Host、跨站 Origin、无 Origin 跨站 Sec-Fetch-Site 均返 403
  const badHost = await rawHttpRequest({
    connectHost: '127.0.0.1',
    connectPort: srv.port,
    method: 'POST',
    requestTarget: '/api/web-preview/session',
    headers: [
      ['Host', `evil.example:${srv.port}`],
      ['Content-Type', 'application/json'],
      ['Content-Length', '35'],
    ],
    rawBody: JSON.stringify({ url: target.localhostOrigin }),
  });
  assert.equal(badHost.status, 403, `非白名单 Host 须返 403，实际 ${badHost.status}`);

  const badOrigin = await srv.api('POST', '/api/web-preview/session', {
    origin: 'https://evil.example',
    json: { url: target.localhostOrigin },
  });
  assert.equal(badOrigin.status, 403, `跨站 Origin 须返 403，实际 ${badOrigin.status}`);

  const crossFetchSite = await srv.api('POST', '/api/web-preview/session', {
    origin: null,
    headers: { 'Sec-Fetch-Site': 'cross-site' },
    json: { url: target.localhostOrigin },
  });
  assert.equal(crossFetchSite.status, 403, `无 Origin 跨站 Sec-Fetch-Site 须返 403，实际 ${crossFetchSite.status}`);

  // 2. 路由首道校验（优先于 415/413/400）：携带边缘隧道标记头访问全部 3 个端点均返 403 PREVIEW_LOCAL_ONLY
  const tunnelHeaderSets = [
    { 'CF-Ray': '88aabbccdd-SJC' },
    { 'CF-Connecting-IP': '203.0.113.10' },
    { 'CF-Visitor': '{"scheme":"https"}' },
    { 'CF-IPCountry': 'US' },
  ];
  for (const th of tunnelHeaderSets) {
    // 故意同时传入非法 Content-Type 与超大体，验证路由首道 403 PREVIEW_LOCAL_ONLY 严格先于 415/413
    const postRes = await srv.api('POST', '/api/web-preview/session', {
      headers: { ...th, 'Content-Type': 'text/plain' },
      body: 'X'.repeat(9000),
    });
    assertJsonError(postRes, 403, 'PREVIEW_LOCAL_ONLY', `POST 隧道头优先级 ${Object.keys(th)[0]}`);

    const statusRes = await srv.api('GET', '/api/web-preview/status', { headers: th });
    assertJsonError(statusRes, 403, 'PREVIEW_LOCAL_ONLY', `GET status 隧道头 ${Object.keys(th)[0]}`);

    const delRes = await srv.api('DELETE', '/api/web-preview/session', { headers: th });
    assertJsonError(delRes, 403, 'PREVIEW_LOCAL_ONLY', `DELETE 隧道头 ${Object.keys(th)[0]}`);
  }

  // 3. 第 2 步：媒体类型与不支持压缩编码 -> 415 PREVIEW_UNSUPPORTED_MEDIA_TYPE
  const plainPost = await srv.api('POST', '/api/web-preview/session', {
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ url: target.localhostOrigin }),
  });
  assertJsonError(plainPost, 415, 'PREVIEW_UNSUPPORTED_MEDIA_TYPE', 'POST text/plain');

  const gzipPost = await srv.api('POST', '/api/web-preview/session', {
    headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
    body: JSON.stringify({ url: target.localhostOrigin }),
  });
  assertJsonError(gzipPost, 415, 'PREVIEW_UNSUPPORTED_MEDIA_TYPE', 'POST Content-Encoding: gzip');

  const plainDel = await srv.api('DELETE', '/api/web-preview/session', {
    headers: { 'Content-Type': 'text/plain' },
    body: '{}',
  });
  assertJsonError(plainDel, 415, 'PREVIEW_UNSUPPORTED_MEDIA_TYPE', '带体 DELETE text/plain');

  // 大小写不敏感 + charset 参数放行
  const upperCt = await srv.api('POST', '/api/web-preview/session', {
    headers: { 'Content-Type': 'APPLICATION/JSON; charset=UTF-8' },
    body: JSON.stringify({ url: target.localhostOrigin }),
  });
  assert.equal(upperCt.status, 200, `大写 APPLICATION/JSON; charset=UTF-8 应放行，实际 ${upperCt.status}`);

  // 4. 第 3 步：请求体体积超 8 KiB (8192 字节) -> 413 PREVIEW_PAYLOAD_TOO_LARGE
  const oversizeBody = JSON.stringify({ url: target.localhostOrigin, pad: 'Z'.repeat(8300) });
  assert.ok(Buffer.byteLength(oversizeBody, 'utf8') > 8192);
  const tooLargePost = await srv.api('POST', '/api/web-preview/session', {
    headers: { 'Content-Type': 'application/json' },
    body: oversizeBody,
  });
  assertJsonError(tooLargePost, 413, 'PREVIEW_PAYLOAD_TOO_LARGE', 'POST > 8KiB');

  const tooLargeDel = await srv.api('DELETE', '/api/web-preview/session', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'a'.repeat(8300) }),
  });
  assertJsonError(tooLargeDel, 413, 'PREVIEW_PAYLOAD_TOO_LARGE', 'DELETE > 8KiB');

  // 5. 非 UTF-8 原始字节请求体 -> 统一 JSON 400 PREVIEW_INVALID_INPUT
  const badUtf8 = Buffer.from([0x7b, 0x22, 0x75, 0x72, 0x6c, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
  const badUtf8Res = await rawHttpRequest({
    connectHost: '127.0.0.1',
    connectPort: srv.port,
    method: 'POST',
    requestTarget: '/api/web-preview/session',
    headers: [
      ['Host', `127.0.0.1:${srv.port}`],
      ['Origin', srv.baseURL],
      ['Content-Type', 'application/json; charset=utf-8'],
      ['Content-Length', String(badUtf8.length)],
    ],
    rawBody: badUtf8,
  });
  assertJsonError(badUtf8Res, 400, 'PREVIEW_INVALID_INPUT', '非 UTF-8 原始字节请求体');

  await srv.api('DELETE', '/api/web-preview/session');
});

test('T05 [§1.1–§1.3, S5, S14] 跨主机物理隔离、先绑新后关旧换源、并发收敛、DELETE 边界与 status 零令牌回显', async () => {
  const hasIpv6 = await isIpv6LoopbackAvailable();

  // 1. 无活跃会话时查询 status
  const emptySt = await srv.api('GET', '/api/web-preview/status');
  assert.equal(emptySt.status, 200);
  assertNoStore(emptySt, '空态 status');
  assert.equal(emptySt.json.ok, true);
  assert.equal(emptySt.json.active, false);
  assert.equal('matchesSession' in emptySt.json, false, '未传 sessionId 须省略 matchesSession');

  const emptyWithId = await srv.api('GET', '/api/web-preview/status?sessionId=abc');
  assert.equal(emptyWithId.status, 200);
  assert.equal(emptyWithId.json.active, false);
  assert.equal(emptyWithId.json.matchesSession, false);

  // 2. 父源为 127.0.0.1 建会话：proxyOrigin 主机必须严格不同于 127.0.0.1（IPv6 可用时为 [::1]）
  const s1 = await srv.api('POST', '/api/web-preview/session', {
    origin: srv.baseURL,
    json: { url: target.localhostOrigin },
  });
  assert.equal(s1.status, 200, `父源 127.0.0.1 建会话失败: ${s1.text}`);
  const p1 = parseProxyOrigin(s1.json.proxyOrigin);
  assert.notEqual(p1.hostname, '127.0.0.1', '父源为 127.0.0.1 时 proxyOrigin 主机严禁同为 127.0.0.1');
  if (hasIpv6) {
    assert.equal(p1.hostname, '[::1]', '本机 IPv6 可用且父源为 127.0.0.1 时须优先分配 [::1]');
  }
  assert.equal(await canConnectTcp(p1.connectHost, p1.port), true, '新绑定的隔离代理端口应处于监听态');

  // 3. status 查询零令牌回显与各参数形态
  const stPlain = await srv.api('GET', '/api/web-preview/status');
  assert.equal(stPlain.status, 200);
  assertNoStore(stPlain, '活跃态 status');
  assert.equal(stPlain.json.ok, true);
  assert.equal(stPlain.json.active, true);
  assert.equal(stPlain.json.proxyOrigin, s1.json.proxyOrigin);
  assert.equal(stPlain.json.targetOrigin, s1.json.targetOrigin);
  assert.equal('sessionId' in stPlain.json, false, 'status 严禁回显 sessionId');
  assert.equal('pickerNonce' in stPlain.json, false, 'status 严禁回显 pickerNonce');
  assert.equal('controlNonce' in stPlain.json, false, 'status 严禁回显 controlNonce');
  assert.equal('matchesSession' in stPlain.json, false, '未传 sessionId 须省略 matchesSession');

  const stBlank = await srv.api('GET', '/api/web-preview/status?sessionId=%20%20');
  assert.equal('matchesSession' in stBlank.json, false, '空白 sessionId 视为未传须省略 matchesSession');

  const stEmpty = await srv.api('GET', '/api/web-preview/status?sessionId=');
  assert.equal('matchesSession' in stEmpty.json, false, '空串 sessionId 视为未传须省略 matchesSession');

  const stMatch = await srv.api('GET', `/api/web-preview/status?sessionId=${s1.json.sessionId}`);
  assert.equal(stMatch.json.matchesSession, true);

  const stMismatch = await srv.api('GET', '/api/web-preview/status?sessionId=not-current-session');
  assert.equal(stMismatch.json.matchesSession, false);

  const stDup = await srv.api('GET', `/api/web-preview/status?sessionId=${s1.json.sessionId}&sessionId=${s1.json.sessionId}`);
  assert.equal(stDup.json.matchesSession, false, '重复 sessionId 参数视为无效比对必须返 false');

  // 4. 父源为 localhost 换源：proxyOrigin 恒定为 127.0.0.1，且先绑新后关旧（旧端口关闭、令牌全轮换）
  const s2 = await srv.api('POST', '/api/web-preview/session', {
    origin: srv.localhostBaseURL,
    headers: { Host: `localhost:${srv.port}` },
    json: { url: `${target.localhostOrigin}/page2` },
  });
  assert.equal(s2.status, 200, `父源 localhost 换源失败: ${s2.text}`);
  const p2 = parseProxyOrigin(s2.json.proxyOrigin);
  assert.equal(p2.hostname, '127.0.0.1', '父源为 localhost 时 proxyOrigin 必须恒定绑定 127.0.0.1');
  assert.notEqual(s2.json.sessionId, s1.json.sessionId, '换源必须轮换 sessionId');
  assert.notEqual(s2.json.pickerNonce, s1.json.pickerNonce, '换源必须轮换 pickerNonce');
  assert.notEqual(s2.json.controlNonce, s1.json.controlNonce, '换源必须轮换 controlNonce');
  assert.notEqual(p2.port, p1.port, '换源必须分配全新动态端口');
  assert.equal(await canConnectTcp(p2.connectHost, p2.port), true, '新代理端口应处于监听态');
  await sleep(100);
  assert.equal(await canConnectTcp(p1.connectHost, p1.port), false, '旧代理端口必须已关闭');

  const stOldAfterReplace = await srv.api('GET', `/api/web-preview/status?sessionId=${s1.json.sessionId}`);
  assert.equal(stOldAfterReplace.json.matchesSession, false);

  // 5. DELETE 边界：不匹配 sessionId 不误杀；非法体返 400 PREVIEW_INVALID_INPUT
  const delWrong = await srv.api('DELETE', '/api/web-preview/session', {
    json: { sessionId: s1.json.sessionId },
  });
  assert.equal(delWrong.status, 200);
  assertNoStore(delWrong, '错 ID DELETE');
  assert.deepEqual(delWrong.json, { ok: true, cleared: false });

  const invalidDeleteBodies = [
    { label: 'DELETE null', body: 'null' },
    { label: 'DELETE 数组', body: '[]' },
    { label: 'DELETE 数字', body: '123' },
    { label: 'DELETE 裸字符串', body: '"abc"' },
    { label: 'DELETE 空白 sessionId', body: JSON.stringify({ sessionId: '   ' }) },
    { label: 'DELETE 空串 sessionId', body: JSON.stringify({ sessionId: '' }) },
    { label: 'DELETE 非字符串 sessionId', body: JSON.stringify({ sessionId: 42 }) },
  ];
  for (const item of invalidDeleteBodies) {
    const res = await srv.api('DELETE', '/api/web-preview/session', {
      headers: { 'Content-Type': 'application/json' },
      body: item.body,
    });
    assertJsonError(res, 400, 'PREVIEW_INVALID_INPUT', item.label);
  }

  // 仍保持 s2 活跃
  const stStillS2 = await srv.api('GET', `/api/web-preview/status?sessionId=${s2.json.sessionId}`);
  assert.equal(stStillS2.json.active, true);
  assert.equal(stStillS2.json.matchesSession, true);

  // 6. 并发 5 路 POST 换源：串行收敛，仅最后活跃端口存活，零孤儿端口
  const concurrent = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      srv.api('POST', '/api/web-preview/session', {
        json: { url: `${target.localhostOrigin}/?seq=${i}` },
      }),
    ),
  );
  for (const r of concurrent) assert.equal(r.status, 200, `并发 POST 不应失败: ${r.text}`);
  const finalStatus = await srv.api('GET', '/api/web-preview/status');
  assert.equal(finalStatus.json.active, true);
  const winnerOrigin = finalStatus.json.proxyOrigin;
  await sleep(150);
  for (const r of concurrent) {
    const info = parseProxyOrigin(r.json.proxyOrigin);
    const alive = await canConnectTcp(info.connectHost, info.port);
    if (r.json.proxyOrigin === winnerOrigin) {
      assert.equal(alive, true, '并发收敛后最终胜出端口须存活');
    } else {
      assert.equal(alive, false, `并发被替换的旧代理端口 ${r.json.proxyOrigin} 须已关闭无孤儿残留`);
    }
  }

  // 7. 0 字节分块传输 DELETE（无 Content-Type）正常销毁并关闭端口
  const zeroChunkedDel = await rawHttpRequest({
    connectHost: '127.0.0.1',
    connectPort: srv.port,
    method: 'DELETE',
    requestTarget: '/api/web-preview/session',
    headers: [
      ['Host', `127.0.0.1:${srv.port}`],
      ['Origin', srv.baseURL],
      ['Transfer-Encoding', 'chunked'],
    ],
    rawBody: '0\r\n\r\n',
  });
  assert.equal(zeroChunkedDel.status, 200, `0 字节分块 DELETE 须放行，实际 ${zeroChunkedDel.status}: ${zeroChunkedDel.text}`);
  assert.deepEqual(zeroChunkedDel.json, { ok: true, cleared: true });

  const winnerInfo = parseProxyOrigin(winnerOrigin);
  await sleep(100);
  assert.equal(await canConnectTcp(winnerInfo.connectHost, winnerInfo.port), false, '销毁后原代理端口必须彻底关闭');

  const afterDelSt = await srv.api('GET', '/api/web-preview/status');
  assert.equal(afterDelSt.json.active, false);

  // 再次无体 DELETE 幂等返回 cleared: false
  const delAgain = await srv.api('DELETE', '/api/web-preview/session');
  assert.equal(delAgain.status, 200);
  assert.deepEqual(delAgain.json, { ok: true, cleared: false });
});
