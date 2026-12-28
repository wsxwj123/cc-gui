// r331 黑盒验收 · 第一段 B：独立回环预览代理门禁、头净化改写、3xx 重定向与 W3C 多策略 CSP（T06–T09）
// 依据：.devflow/r331-embedded-web-preview-picker-接口.md（§2.1–§2.2, S6–S9）
// 零内部模块导入，仅通过公开 HTTP/TCP/WebSocket 接口观测外部行为。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertJsonError,
  assertNoCors,
  assertNoStore,
  parseProxyOrigin,
  probeWsUpgrade,
  rawHttpRequest,
  startIsolatedServer,
} from './helpers/harness.mjs';
import { startTargetSiteStub } from './helpers/target-site-stub.mjs';

let srv;
let target;
let session;
let proxy;

async function ensureSession() {
  const res = await srv.api('POST', '/api/web-preview/session', {
    origin: srv.baseURL,
    json: { url: target.localhostOrigin },
  });
  assert.equal(res.status, 200, `创建测试预览会话失败: ${res.text}`);
  session = res.json;
  proxy = parseProxyOrigin(session.proxyOrigin);
}

test.before(async () => {
  srv = await startIsolatedServer({ tag: 'api02' });
  target = await startTargetSiteStub({ host: '127.0.0.1', appPort: srv.port });
  await ensureSession();
});

test.after(async () => {
  if (target) await target.close();
  if (srv) await srv.stop();
});

test('T06 [§2.1–§2.2, S6] 代理 Host 门禁、只读方法白名单、禁 WS 升级、HEAD 错误无体与 HMR 探活 503', async () => {
  target.clearLogs();

  // 1. Host 不精确匹配 proxyOrigin -> 403 PREVIEW_ACCESS_FORBIDDEN
  const wrongHost = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/echo',
    headers: [['Host', `localhost:${proxy.port}`]],
  });
  assertJsonError(wrongHost, 403, 'PREVIEW_ACCESS_FORBIDDEN', '代理错误 Host');
  assertNoCors(wrongHost, '代理错误 Host');

  // 2. 只读方法白名单：POST / PUT / PATCH / DELETE / OPTIONS / TRACE 均返 405 且不透传目标
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE']) {
    const res = await rawHttpRequest({
      connectHost: proxy.connectHost,
      connectPort: proxy.port,
      method,
      requestTarget: '/echo',
      headers: [
        ['Host', proxy.hostHeader],
        ['Sec-Fetch-Dest', 'empty'],
      ],
      rawBody: method === 'POST' ? 'hello=1' : null,
    });
    assertJsonError(res, 405, 'PREVIEW_METHOD_NOT_ALLOWED', `只读拦截 ${method}`);
    assertNoCors(res, `只读拦截 ${method}`);
    assert.ok(
      String(res.headers['content-security-policy'] || '').includes(`frame-ancestors ${srv.baseURL}`),
      `${method} 405 响应须含 frame-ancestors <冻结父源>`,
    );
    assert.equal(String(res.headers['x-content-type-options'] || '').toLowerCase(), 'nosniff');
  }
  assert.equal(target.receivedRequests.length, 0, '非 GET/HEAD 请求绝不得转发至目标服务');

  // 3. GET iframe 导航错误返零脚本静态 HTML 提示页 vs 非导航返 JSON
  const navErr = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/redirect?code=302&loc=https://evil.example/',
    headers: [
      ['Host', proxy.hostHeader],
      ['Sec-Fetch-Dest', 'iframe'],
      ['Accept', 'text/html,*/*'],
    ],
  });
  assert.equal(navErr.status, 403);
  assert.ok(String(navErr.headers['content-type'] || '').includes('text/html'), 'iframe 导航错误须返 text/html 提示页');
  assert.ok(navErr.text.includes('PREVIEW_REDIRECT_BLOCKED'), 'iframe 静态错误页须包含错误码');
  assert.equal(/<script\b/i.test(navErr.text), false, 'iframe 静态错误页必须零脚本');
  assertNoStore(navErr, 'iframe 静态错误页');
  assert.equal(String(navErr.headers['x-content-type-options'] || '').toLowerCase(), 'nosniff');

  // 4. HEAD 命中错误条件：仅返状态码与安全头，响应体严格 0 字节
  const headErr = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'HEAD',
    requestTarget: '/redirect?code=302&loc=https://evil.example/',
    headers: [
      ['Host', proxy.hostHeader],
      ['Sec-Fetch-Dest', 'iframe'],
    ],
  });
  assert.equal(headErr.status, 403);
  assert.equal(headErr.rawBody.length, 0, `HEAD 错误响应绝不得输出响应体，实际 ${headErr.rawBody.length} 字节`);
  assertNoStore(headErr, 'HEAD 错误响应');

  // 5. WebSocket 协议升级禁止透传：不得收到 101，且目标未收到 upgrade 事件
  target.clearLogs();
  const wsRes = await probeWsUpgrade({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    hostHeader: proxy.hostHeader,
    path: '/ws-check',
    origin: session.proxyOrigin,
  });
  assert.notEqual(wsRes.status, 101, '代理严禁允许 WebSocket 协议升级');
  assert.equal(target.upgradeAttempts.length, 0, '目标服务绝不得收到任何 WebSocket 升级请求');

  // 6. HMR 探活死循环防护：全部返回 503 PREVIEW_HMR_DISABLED 且不转发目标
  target.clearLogs();
  const hmrCases = [
    { label: '/__vite_ping', path: '/__vite_ping', headers: [] },
    { label: '/app/__vite_ping', path: '/app/__vite_ping', headers: [] },
    { label: 'Accept: text/x-vite-ping', path: '/', headers: [['Accept', 'TEXT/X-VITE-PING']] },
    { label: '/_next/webpack-hmr + SSE', path: '/_next/webpack-hmr', headers: [['Accept', 'text/event-stream']] },
    { label: '/sub/_next/webpack-hmr + SSE', path: '/sub/_next/webpack-hmr', headers: [['Accept', 'text/event-stream, */*']] },
  ];
  for (const c of hmrCases) {
    const r = await rawHttpRequest({
      connectHost: proxy.connectHost,
      connectPort: proxy.port,
      method: 'GET',
      requestTarget: c.path,
      headers: [['Host', proxy.hostHeader], ...c.headers],
    });
    assertJsonError(r, 503, 'PREVIEW_HMR_DISABLED', `HMR 拦截 ${c.label}`);
  }
  assert.equal(target.receivedRequests.length, 0, 'HMR 探活拦截绝不得转发至上游目标');
});

test('T07 [§2.2, S7] 出站头净化、同源 Origin/Referer 改写、父源 Referer 剥离与入站危险响应头剥离', async () => {
  // 场景 A：入站带父页面源 Referer + 全部应被剥离的敏感/代理/隧道头
  const resParentRef = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/echo?mode=json&stripTest=1',
    headers: [
      ['Host', proxy.hostHeader],
      ['Sec-Fetch-Dest', 'iframe'],
      ['Sec-Fetch-Site', 'cross-site'],
      ['Referer', `${srv.baseURL}/chat/session-1`],
      ['Cookie', 'cgui_auth=topsecret; other=1'],
      ['Authorization', 'Bearer super-secret-token'],
      ['Proxy-Authorization', 'Basic dXNlcjpwYXNz'],
      ['X-Forwarded-For', '1.2.3.4'],
      ['X-Forwarded-Host', 'evil.example'],
      ['X-Forwarded-Proto', 'https'],
      ['Forwarded', 'for=1.2.3.4'],
      ['CF-Ray', 'ray-fake'],
      ['CF-Connecting-IP', '5.6.7.8'],
      ['CF-Visitor', '{"scheme":"https"}'],
      ['CF-IPCountry', 'US'],
      ['Accept-Encoding', 'gzip, deflate, br'],
    ],
  });
  assert.equal(resParentRef.status, 200, `场景 A 期望 200，实际 ${resParentRef.status}: ${resParentRef.text}`);
  assert.ok(resParentRef.json && resParentRef.json.headers, '应返回上游回显头');
  const upstreamHeadersA = resParentRef.json.headers;

  for (const stripped of [
    'cookie',
    'authorization',
    'proxy-authorization',
    'sec-fetch-site',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'forwarded',
    'cf-ray',
    'cf-connecting-ip',
    'cf-visitor',
    'cf-ipcountry',
    'referer', // 父页面源 Referer 必须剥离
  ]) {
    assert.equal(upstreamHeadersA[stripped], undefined, `出站请求必须剥离 ${stripped}，实际值: ${upstreamHeadersA[stripped]}`);
  }
  assert.equal(upstreamHeadersA.host, `localhost:${target.port}`, '出站 Host 须精确为目标白名单主机端口');
  assert.equal(String(upstreamHeadersA['accept-encoding'] || '').toLowerCase(), 'identity', '出站默认应携带 Accept-Encoding: identity');

  // 验证浏览器侧响应头危险头均已剥离
  for (const strippedResp of [
    'set-cookie',
    'x-frame-options',
    'strict-transport-security',
    'access-control-allow-origin',
    'access-control-allow-credentials',
    'content-security-policy-report-only',
  ]) {
    assert.equal(resParentRef.headers[strippedResp], undefined, `响应必须剥离 ${strippedResp}`);
  }

  // 场景 B：入站携带等于 proxyOrigin 的 Origin 与 Referer -> 出站改写为 targetOrigin 对应路径与查询串
  const resSameOrigin = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/echo?mode=json',
    headers: [
      ['Host', proxy.hostHeader],
      ['Sec-Fetch-Dest', 'empty'],
      ['Sec-Fetch-Site', 'same-origin'],
      ['Origin', session.proxyOrigin],
      ['Referer', `${session.proxyOrigin}/app/view?x=1&y=2`],
    ],
  });
  assert.equal(resSameOrigin.status, 200, `场景 B 期望 200，实际 ${resSameOrigin.status}: ${resSameOrigin.text}`);
  const upstreamHeadersB = resSameOrigin.json.headers;
  assert.equal(upstreamHeadersB.origin, session.targetOrigin, '同源 Origin 须改写为 targetOrigin');
  assert.equal(upstreamHeadersB.referer, `${session.targetOrigin}/app/view?x=1&y=2`, '同源 Referer 须改写为 targetOrigin+路径+查询串');
});

test('T08 [§2.2, S8] 全 3xx 重定向逃逸拦截（含空白与反斜杠绕过）与同源相对路径安全改写', async () => {
  const blockedCases = [
    { code: 301, loc: ' http://169.254.169.254/ ' },
    { code: 302, loc: 'http://127.0.0.1:6677/' },
    { code: 302, loc: 'https://evil.example/' },
    { code: 303, loc: '//evil.example/steal' },
    { code: 307, loc: '\\\\evil.example/steal' },
    { code: 308, loc: '/\\evil.example/steal' },
    { code: 302, loc: '\\/evil.example/steal' },
    { code: 302, loc: 'javascript:alert(1)' },
  ];

  for (const c of blockedCases) {
    const qs = new URLSearchParams({ code: String(c.code), loc: c.loc }).toString();
    const res = await rawHttpRequest({
      connectHost: proxy.connectHost,
      connectPort: proxy.port,
      method: 'GET',
      requestTarget: `/redirect?${qs}`,
      headers: [
        ['Host', proxy.hostHeader],
        ['Sec-Fetch-Dest', 'empty'],
      ],
    });
    assertJsonError(res, 403, 'PREVIEW_REDIRECT_BLOCKED', `拦截重定向 ${c.code} -> ${JSON.stringify(c.loc)}`);
    assert.equal(res.headers.location, undefined, '被拦截的重定向严禁输出原 Location 头');
    assertNoCors(res, '拦截重定向');
    assert.ok(String(res.headers['content-security-policy'] || '').includes(`frame-ancestors ${srv.baseURL}`));
    assert.equal(String(res.headers['x-content-type-options'] || '').toLowerCase(), 'nosniff');
  }

  // 正向对照：同源绝对地址与同源相对路径均保留 3xx 状态码且改写为单 / 开头（次字符非 / 非 \）
  const allowAbsQs = new URLSearchParams({
    code: '302',
    loc: `${session.targetOrigin}/next/page?k=1#sec`,
  }).toString();
  const okAbs = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: `/redirect?${allowAbsQs}`,
    headers: [['Host', proxy.hostHeader]],
  });
  assert.equal(okAbs.status, 302, `同源 302 应保留状态码，实际 ${okAbs.status}: ${okAbs.text}`);
  assert.equal(okAbs.headers.location, '/next/page?k=1#sec', '同源绝对 Location 须改写为相对路径+查询+片段');
  assert.ok(/^\/(?![/\\])/.test(okAbs.headers.location), '改写后 Location 须以单 / 开头且次字符非 / 非 \\');
});

test('T09 [§2.1–§2.2, S9] 跨站/同站蹭读防护、iframe Referer 校验与 W3C 多策略 CSP 兼容', async () => {
  // 1. 跨源 Origin -> 403 PREVIEW_ACCESS_FORBIDDEN
  const badOrigin = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/echo',
    headers: [
      ['Host', proxy.hostHeader],
      ['Origin', 'https://evil.example'],
    ],
  });
  assertJsonError(badOrigin, 403, 'PREVIEW_ACCESS_FORBIDDEN', '跨源 Origin 读取代理');
  assertNoCors(badOrigin, '跨源 Origin');

  // 2. 非 iframe 携带 cross-site 或 same-site -> 均返 403 PREVIEW_ACCESS_FORBIDDEN
  for (const sfs of ['cross-site', 'same-site']) {
    const res = await rawHttpRequest({
      connectHost: proxy.connectHost,
      connectPort: proxy.port,
      method: 'GET',
      requestTarget: '/echo',
      headers: [
        ['Host', proxy.hostHeader],
        ['Sec-Fetch-Dest', 'empty'],
        ['Sec-Fetch-Site', sfs],
      ],
    });
    assertJsonError(res, 403, 'PREVIEW_ACCESS_FORBIDDEN', `非 iframe Sec-Fetch-Site: ${sfs}`);
    assertNoCors(res, `非 iframe ${sfs}`);
  }

  // 3. iframe 导航带第三方 Referer -> 403 PREVIEW_ACCESS_FORBIDDEN
  const badIframeRef = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/',
    headers: [
      ['Host', proxy.hostHeader],
      ['Sec-Fetch-Dest', 'iframe'],
      ['Referer', 'https://evil.example/embed'],
    ],
  });
  assert.equal(badIframeRef.status, 403, `iframe 第三方 Referer 须返 403，实际 ${badIframeRef.status}`);
  assertNoCors(badIframeRef, 'iframe 第三方 Referer');

  // 4. 目标无 CSP 时自动写入精确 frame-ancestors <冻结父源>
  const noCsp = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/echo?mode=html',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
  });
  assert.equal(noCsp.status, 200);
  assertNoCors(noCsp, '无 CSP HTML');
  assert.ok(
    String(noCsp.headers['content-security-policy'] || '').includes(`frame-ancestors ${srv.baseURL}`),
    `无 CSP 目标须补充 frame-ancestors ${srv.baseURL}`,
  );

  // 5. W3C 逗号合并双策略：default-src 'none', frame-ancestors 'none'
  const dualPolicy = "default-src 'none', frame-ancestors 'none'";
  const dualRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: `/echo?mode=html&csp=${encodeURIComponent(dualPolicy)}`,
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
  });
  assert.equal(dualRes.status, 200);
  const cspList = (dualRes.multiHeaders['content-security-policy'] || [])
    .flatMap((v) => v.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
  assert.ok(cspList.length >= 2, `逗号合并双策略拆分后须保留至少 2 条策略，实际: ${JSON.stringify(cspList)}`);
  for (const pol of cspList) {
    assert.ok(pol.includes(`frame-ancestors ${srv.baseURL}`), `每条独立策略须写入 frame-ancestors ${srv.baseURL}，实际: ${pol}`);
    assert.equal(/frame-ancestors\s+'none'/i.test(pol), false, `原有 frame-ancestors 'none' 须被移除，实际: ${pol}`);
  }
  const firstPol = cspList.find((p) => /default-src\s+'none'/i.test(p));
  assert.ok(firstPol, `不得篡改原 default-src 'none'，实际: ${JSON.stringify(cspList)}`);
  const nonceMatch = firstPol.match(/script-src[^;]*'nonce-([A-Za-z0-9+/=_-]+)'/i);
  assert.ok(nonceMatch, `由 default-src 'none' 派生的独立 script-src 须带一次性 nonce，实际: ${firstPol}`);
  assert.ok(
    dualRes.text.includes(`nonce="${nonceMatch[1]}"`) || dualRes.text.includes(`nonce='${nonceMatch[1]}'`),
    '注入的 <script> 标签须携带与 CSP 匹配的 nonce 属性',
  );

  // 6. script-src 'self' 'unsafe-inline' 场景：已含 'self' 且无 'strict-dynamic' -> 跳过追加 nonce 以保护 'unsafe-inline'
  const unsafeInlinePolicy = "default-src 'self'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'";
  const uiRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: `/echo?mode=html&csp=${encodeURIComponent(unsafeInlinePolicy)}`,
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
  });
  assert.equal(uiRes.status, 200);
  const uiCsp = String(uiRes.headers['content-security-policy'] || '');
  assert.ok(uiCsp.includes("'unsafe-inline'"), `须保留 'unsafe-inline'，实际: ${uiCsp}`);
  assert.equal(/'nonce-/i.test(uiCsp), false, `含 'self' 且无 'strict-dynamic' 时严禁追加 nonce 破坏 'unsafe-inline'，实际: ${uiCsp}`);
  assert.ok(uiCsp.includes(`frame-ancestors ${srv.baseURL}`));

  // 7. 未执行注入的静态资源带 default-src 'none'：仅覆写 frame-ancestors，严禁放宽脚本指令或移除 'none'
  const staticRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: `/echo?mode=js&csp=${encodeURIComponent("default-src 'none'")}`,
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'script']],
  });
  assert.equal(staticRes.status, 200);
  const staticCsp = String(staticRes.headers['content-security-policy'] || '');
  assert.ok(/default-src\s+'none'/i.test(staticCsp), `未注入静态资源须保留 default-src 'none'，实际: ${staticCsp}`);
  assert.equal(/script-src/i.test(staticCsp), false, `未注入静态资源严禁新增 script-src，实际: ${staticCsp}`);
  assert.equal(/'nonce-/i.test(staticCsp), false, `未注入静态资源严禁追加 nonce，实际: ${staticCsp}`);
  assert.ok(staticCsp.includes(`frame-ancestors ${srv.baseURL}`));
});
