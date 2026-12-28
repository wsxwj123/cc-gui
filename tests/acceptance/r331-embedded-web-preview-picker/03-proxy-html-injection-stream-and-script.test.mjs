// r331 黑盒验收 · 第一段 C：HTML5 词法注入、全压缩流、编码嗅探、选区脚本单次消费、分档限流、超时与主应用跨源保护（T10–T16）
// 依据：.devflow/r331-embedded-web-preview-picker-接口.md（§1.1, §2.2, S5, S10, S11, S13）
// 零内部模块导入，纯黑盒外部网络观测。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertJsonError,
  assertNoCors,
  assertNoStore,
  canConnectTcp,
  getClosedLocalPort,
  isIpv6LoopbackAvailable,
  parseProxyOrigin,
  probeWsUpgrade,
  rawHttpRequest,
  sleep,
  startIsolatedServer,
} from './helpers/harness.mjs';
import { startTargetSiteStub } from './helpers/target-site-stub.mjs';

let srv;
let target;
let session;
let proxy;

async function openPreview(url) {
  const res = await srv.api('POST', '/api/web-preview/session', {
    origin: srv.baseURL,
    json: { url },
  });
  assert.equal(res.status, 200, `建立预览会话失败 (${url}): ${res.text}`);
  session = res.json;
  proxy = parseProxyOrigin(session.proxyOrigin);
  return session;
}

function extractInjectedScriptSrc(html, proxyOrigin) {
  const escaped = proxyOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<script\\b[^>]*\\bsrc=(["'])(${escaped}\\/[^"']+)\\1`, 'i');
  const m = html.match(re);
  return m ? m[2] : null;
}

test.before(async () => {
  srv = await startIsolatedServer({ tag: 'api03' });
  target = await startTargetSiteStub({ host: '127.0.0.1', appPort: srv.port });
  await openPreview(target.localhostOrigin);
});

test.after(async () => {
  if (target) await target.close();
  if (srv) await srv.stop();
});

test('T10 [§2.2, S10] HTML5 词法边界注入、前置 <script> 优先、<base href> 免疫与头重算', async () => {
  // 1. 常规词法边界页（含空注释 <!-->/<!--->, 伪注释 <?head>, <script> 内 </head>, <template>, <textarea>, <plaintext>, <base href>, ETag）
  const res = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/lexical-edge?mode=standard',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
  });
  assert.equal(res.status, 200, `词法边界页须返 200，实际 ${res.status}`);
  assertNoStore(res, '词法边界页');
  assert.equal(String(res.headers['x-content-type-options'] || '').toLowerCase(), 'nosniff');

  // 改写后头重算：必须剥离 Content-Encoding / Transfer-Encoding / ETag，并精确重算 Content-Length
  assert.equal(res.headers['content-encoding'], undefined, '改写后须剥离 Content-Encoding');
  assert.equal(res.headers['transfer-encoding'], undefined, '改写后须剥离 Transfer-Encoding');
  assert.equal(res.headers.etag, undefined, '改写后须剥离 ETag');
  assert.equal(Number(res.headers['content-length']), res.body.length, 'Content-Length 必须精确等于改写后 UTF-8 字节长度');
  assert.ok(res.text.trimEnd().endsWith('</html>'), 'HTML 尾部 </html> 绝不能被截断');

  // 脚本 src 必须使用绝对同源 proxyOrigin 地址免疫 <base href>
  const injectedSrc = extractInjectedScriptSrc(res.text, session.proxyOrigin);
  assert.ok(injectedSrc, `注入脚本 src 必须以绝对同源 ${session.proxyOrigin}/ 开头`);

  // 确认原脚本字符串字面量零破坏且注入点位于真实顶层 <head> 开标签之后
  assert.ok(res.text.includes('var tricky = "</head><img src=x onerror=alert(1)>";'), '原有内联 <script> 字面量绝不能被破坏');
  const headOpenIdx = res.text.indexOf('<head>');
  const injectedIdx = res.text.indexOf(injectedSrc);
  const literalScriptIdx = res.text.indexOf('<script id="literal-script">');
  assert.ok(headOpenIdx !== -1 && injectedIdx > headOpenIdx && injectedIdx < literalScriptIdx, '注入应位于顶层 <head> 之后且早于页面 <script>');

  // 2. <head> 前存在顶层前置 <script> 时，注入须位于该首个顶层 <script> 之前
  const preRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/lexical-edge?mode=pre-head-script',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
  });
  assert.equal(preRes.status, 200);
  const preSrc = extractInjectedScriptSrc(preRes.text, session.proxyOrigin);
  assert.ok(preSrc, '前置脚本页须成功注入选区脚本');
  const preInjectedIdx = preRes.text.indexOf(preSrc);
  const earlyScriptIdx = preRes.text.indexOf('<script id="early-top-script">');
  assert.ok(preInjectedIdx !== -1 && earlyScriptIdx !== -1 && preInjectedIdx < earlyScriptIdx, '当 <head> 前存在顶层 <script> 时，注入必须插于首个 <script> 之前');
});

test('T11 [§2.2, S10] 全压缩流解压注入（gzip/x-gzip/deflate/br）、多编码/字符集嗅探/非 iframe/HEAD 跳过注入直通', async () => {
  // 1. 4 种单一标准压缩编码均正确解压、注入、剥离 Content-Encoding 与 ETag
  for (const enc of ['gzip', 'x-gzip', 'deflate', 'br']) {
    const res = await rawHttpRequest({
      connectHost: proxy.connectHost,
      connectPort: proxy.port,
      method: 'GET',
      requestTarget: `/compressed?enc=${encodeURIComponent(enc)}`,
      headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
    });
    assert.equal(res.status, 200, `${enc} 压缩页须返 200，实际 ${res.status}`);
    assert.equal(res.headers['content-encoding'], undefined, `${enc} 改写后须剥离 Content-Encoding`);
    assert.ok(res.text.includes(`COMPRESSED_${enc.toUpperCase()}_OK`), `${enc} 解压内容须完整`);
    assert.ok(extractInjectedScriptSrc(res.text, session.proxyOrigin), `${enc} 压缩页须完成脚本注入`);
    assert.equal(Number(res.headers['content-length']), res.body.length, `${enc} Content-Length 须精确重算`);
  }

  // 2. 多值叠加压缩与未知编码跳过注入直通
  const multiRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/compressed?enc=multi',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
  });
  assert.equal(multiRes.status, 200);
  assert.equal(String(multiRes.headers['content-encoding'] || '').toLowerCase(), 'gzip, br', '多值叠加压缩须跳过注入直通并保留原编码头');

  const unknownRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/compressed?enc=unknown',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
  });
  assert.equal(unknownRes.status, 200);
  assert.equal(extractInjectedScriptSrc(unknownRes.text, session.proxyOrigin), null, '未知编码须跳过注入直通');

  // 3. 缺省 charset 但命中 UTF-16 BOM 或前 1024 字节 <meta charset="gbk"> 跳过注入直通
  const utf16Res = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/charset-edge?kind=utf16-bom',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
  });
  assert.equal(utf16Res.status, 200);
  assert.equal(utf16Res.body[0], 0xff, 'UTF-16 LE BOM 须原样透传不被按 UTF-8 改写破坏');
  assert.equal(utf16Res.body[1], 0xfe);

  const gbkRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/charset-edge?kind=meta-gbk',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
  });
  assert.equal(gbkRes.status, 200);
  assert.equal(extractInjectedScriptSrc(gbkRes.text, session.proxyOrigin), null, '前 1024 字节声明 gbk 时须跳过注入直通');

  // 4. 无顶层结构极简片段、Sec-Fetch-Dest: empty 与 HEAD 均跳过注入
  const fragRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/charset-edge?kind=fragment-no-structure',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
  });
  assert.equal(fragRes.status, 200);
  assert.equal(extractInjectedScriptSrc(fragRes.text, session.proxyOrigin), null, '无顶层结构文档须跳过注入直通');

  const fetchHtmlRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'empty']],
  });
  assert.equal(fetchHtmlRes.status, 200);
  assert.equal(extractInjectedScriptSrc(fetchHtmlRes.text, session.proxyOrigin), null, 'Sec-Fetch-Dest: empty 的 fetch HTML 须跳过注入');

  const headHtmlRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'HEAD',
    requestTarget: '/',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
  });
  assert.equal(headHtmlRes.status, 200);
  assert.equal(headHtmlRes.rawBody.length, 0, 'HEAD HTML 响应体必须为空');
});

test('T12 [§2.2, S11] 选区脚本端点单次消费契约（HEAD/非 script 不消费，首次 200，二次/伪造/换源 404）', async () => {
  const htmlRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
  });
  assert.equal(htmlRes.status, 200);
  const scriptUrl = extractInjectedScriptSrc(htmlRes.text, session.proxyOrigin);
  assert.ok(scriptUrl, '首页 HTML 须注入绝对同源选区脚本地址');
  const scriptPath = new URL(scriptUrl).pathname + new URL(scriptUrl).search;

  // 1. HEAD 请求 -> 405 PREVIEW_METHOD_NOT_ALLOWED 且不消费令牌
  const headScript = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'HEAD',
    requestTarget: scriptPath,
    headers: [['Host', proxy.hostHeader]],
  });
  assert.equal(headScript.status, 405, `脚本端点 HEAD 须返 405，实际 ${headScript.status}`);
  assert.equal(headScript.rawBody.length, 0, 'HEAD 405 严禁输出响应体');

  // 2. 带 Sec-Fetch-Dest: empty -> 403 PREVIEW_SCRIPT_FORBIDDEN 且不消费令牌
  const wrongDest = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: scriptPath,
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'empty']],
  });
  assertJsonError(wrongDest, 403, 'PREVIEW_SCRIPT_FORBIDDEN', '脚本端点非 script 目标');

  // 3. 首次合法 GET (Sec-Fetch-Dest: script) -> 200 并销毁令牌
  const firstGet = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: scriptPath,
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'script']],
  });
  assert.equal(firstGet.status, 200, `首次合法 GET 脚本须返 200（前两步不得消费令牌），实际 ${firstGet.status}: ${firstGet.text}`);
  assert.ok(String(firstGet.headers['content-type'] || '').includes('application/javascript'), '脚本须返 application/javascript');
  assertNoStore(firstGet, '选区脚本响应');
  assert.equal(String(firstGet.headers['x-content-type-options'] || '').toLowerCase(), 'nosniff');
  assert.ok(firstGet.body.length > 50, '选区脚本内容不应为空');

  // 4. 紧接二次重放 -> 404 PREVIEW_SCRIPT_NOT_FOUND
  const secondGet = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: scriptPath,
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'script']],
  });
  assertJsonError(secondGet, 404, 'PREVIEW_SCRIPT_NOT_FOUND', '脚本令牌二次重放');

  // 5. 篡改令牌 -> 404 PREVIEW_SCRIPT_NOT_FOUND
  const forgedPath = scriptPath.replace(/[0-9a-f]{8}/i, 'deadbeef');
  const forgedGet = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: forgedPath === scriptPath ? `${scriptPath}x` : forgedPath,
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'script']],
  });
  assertJsonError(forgedGet, 404, 'PREVIEW_SCRIPT_NOT_FOUND', '伪造脚本令牌');
});

test('T13 [§2.2, S10, S13] 5 MiB 注入上限、压缩炸弹拦截、50 MiB 直通上限与 204/206 协议合规', async () => {
  // 1. 需注入 HTML 预检 > 5 MiB -> 502 PREVIEW_BODY_TOO_LARGE
  const htmlClOver = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/large?mode=html-cl-over-5m',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe'], ['Accept', 'application/json']],
  });
  assert.equal(htmlClOver.status, 502, `预检超 5 MiB HTML 须返 502，实际 ${htmlClOver.status}`);
  assert.ok(htmlClOver.text.includes('PREVIEW_BODY_TOO_LARGE'), '响应须含 PREVIEW_BODY_TOO_LARGE');

  // 2. 需注入 HTML 无 Content-Length 分块实收 > 5 MiB -> 502 PREVIEW_BODY_TOO_LARGE
  const htmlChunkOver = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/large?mode=html-chunked-over-5m',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe'], ['Accept', 'application/json']],
  });
  assert.equal(htmlChunkOver.status, 502, `分块超 5 MiB HTML 须返 502，实际 ${htmlChunkOver.status}`);
  assert.ok(htmlChunkOver.text.includes('PREVIEW_BODY_TOO_LARGE'));

  // 3. 小体积 gzip 解压后 > 5 MiB 压缩炸弹 -> 502 PREVIEW_BODY_TOO_LARGE
  const bombRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/compressed?enc=bomb',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe'], ['Accept', 'application/json']],
  });
  assert.equal(bombRes.status, 502, `解压超 5 MiB 压缩炸弹须返 502，实际 ${bombRes.status}`);
  assert.ok(bombRes.text.includes('PREVIEW_BODY_TOO_LARGE'));

  // 4. 跳过注入直通的 6 MiB 静态资源与非 iframe HTML（> 5 MiB 且 < 50 MiB）正常放行
  const static6m = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/large?mode=static-6m',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'empty']],
    timeoutMs: 20_000,
  });
  assert.equal(static6m.status, 200, `6 MiB 直通静态资源须放行，实际 ${static6m.status}`);
  assert.equal(static6m.body.length, 6 * 1024 * 1024, '6 MiB 静态资源字节须完整无截断');

  const html6mPass = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/large?mode=html-6m-passthrough',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'empty']],
    timeoutMs: 20_000,
  });
  assert.equal(html6mPass.status, 200, `6 MiB 非 iframe 跳过注入 HTML 须放行，实际 ${html6mPass.status}`);
  assert.equal(html6mPass.body.length, 6 * 1024 * 1024);

  // 5. 直通资源预检 > 50 MiB -> 502 PREVIEW_BODY_TOO_LARGE
  const cl50Over = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/large?mode=static-cl-over-50m',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'empty']],
  });
  assertJsonError(cl50Over, 502, 'PREVIEW_BODY_TOO_LARGE', '直通资源预检超 50 MiB');

  // 6. 直通资源流式写头后超 50 MiB -> 必须中止流传输，绝不得放行 52 MiB
  const stream50Over = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/large?mode=static-chunked-over-50m',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'empty']],
    timeoutMs: 25_000,
  });
  assert.ok(
    stream50Over.status === 502 || stream50Over.aborted || !stream50Over.chunkedComplete || stream50Over.body.length < 51 * 1024 * 1024,
    `直通流式超 50 MiB 须中止连接，实际 status=${stream50Over.status}, bytes=${stream50Over.body.length}`,
  );

  // 7. 204 与 206 合规：204 无违规 Content-Length/Transfer-Encoding，206 不注入
  const res204 = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/status-code?code=204',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'empty']],
  });
  assert.equal(res204.status, 204);
  assert.equal(res204.headers['transfer-encoding'], undefined, '204 不得携带 Transfer-Encoding');
  assert.equal(res204.headers['content-length'], undefined, '204 不得携带 Content-Length');
  assert.equal(res204.rawBody.length, 0);

  const res206 = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/status-code?code=206',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
  });
  assert.equal(res206.status, 206);
  assert.equal(extractInjectedScriptSrc(res206.text, session.proxyOrigin), null, '206 部分内容严禁执行脚本注入');
});

test('T14 [§2.2] 上游不可达返 502 PREVIEW_UPSTREAM_UNREACHABLE 与响应头超 10 秒返 504 PREVIEW_UPSTREAM_TIMEOUT', async () => {
  // 1. 连接已关闭的本地高端口 -> 502 PREVIEW_UPSTREAM_UNREACHABLE（区分 iframe 静态页与非导航 JSON）
  const closedPort = await getClosedLocalPort();
  await openPreview(`http://127.0.0.1:${closedPort}/`);

  const jsonUnreach = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'empty']],
  });
  assertJsonError(jsonUnreach, 502, 'PREVIEW_UPSTREAM_UNREACHABLE', '不可达端口非导航 JSON');

  const htmlUnreach = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe'], ['Accept', 'text/html']],
  });
  assert.equal(htmlUnreach.status, 502);
  assert.ok(String(htmlUnreach.headers['content-type'] || '').includes('text/html'));
  assert.ok(htmlUnreach.text.includes('PREVIEW_UPSTREAM_UNREACHABLE'));
  assert.equal(/<script\b/i.test(htmlUnreach.text), false, '502 静态提示页必须零脚本');

  // 2. 上游挂起不返回响应头 -> 10 秒超时返 504 PREVIEW_UPSTREAM_TIMEOUT
  await openPreview(target.localhostOrigin);
  const tStart = Date.now();
  const timeoutRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/hang',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'empty']],
    timeoutMs: 18_000,
  });
  const elapsed = Date.now() - tStart;
  assertJsonError(timeoutRes, 504, 'PREVIEW_UPSTREAM_TIMEOUT', '上游响应头超时');
  assert.ok(elapsed >= 9000 && elapsed <= 15_000, `响应头超时应在 10s 左右触发，实际 ${elapsed}ms`);
});

test('T15 [§1.1, §2.2] localhost 多回环直连回退与 64 条脚本令牌有界 FIFO 淘汰及清理零泄漏', async () => {
  // 1. 仅监听 127.0.0.1 的目标通过 http://localhost:<port> 访问（macOS 下 localhost 常先试 ::1 再回退 127.0.0.1）
  await openPreview(target.localhostOrigin);
  const v4Ok = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: '/echo?mode=json',
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'empty']],
  });
  assert.equal(v4Ok.status, 200, `localhost 访问仅 IPv4 监听目标须回退成功，实际 ${v4Ok.status}`);

  // 2. 若本机支持 IPv6，再验证仅监听 ::1 的目标通过 http://localhost:<port> 同样可通
  if (await isIpv6LoopbackAvailable()) {
    const v6Target = await startTargetSiteStub({ host: '::1', appPort: srv.port });
    try {
      await openPreview(`http://localhost:${v6Target.port}/`);
      const v6Ok = await rawHttpRequest({
        connectHost: proxy.connectHost,
        connectPort: proxy.port,
        method: 'GET',
        requestTarget: '/echo?mode=json',
        headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'empty']],
      });
      assert.equal(v6Ok.status, 200, `localhost 访问仅 IPv6 监听目标须直连回退成功，实际 ${v6Ok.status}`);
    } finally {
      await v6Target.close();
    }
  }

  // 3. 选区脚本令牌有界上限 64 条（满额先入先出淘汰）：连续注入 66 次，第 1 条须被淘汰返 404，第 66 条仍有效返 200
  await openPreview(target.localhostOrigin);
  const issuedPaths = [];
  for (let i = 0; i < 66; i += 1) {
    const r = await rawHttpRequest({
      connectHost: proxy.connectHost,
      connectPort: proxy.port,
      method: 'GET',
      requestTarget: `/?tok=${i}`,
      headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'iframe']],
    });
    assert.equal(r.status, 200);
    const src = extractInjectedScriptSrc(r.text, session.proxyOrigin);
    assert.ok(src, `第 ${i + 1} 次 HTML 注入须签发脚本令牌`);
    const u = new URL(src);
    issuedPaths.push(`${u.pathname}${u.search}`);
  }
  const oldestRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: issuedPaths[0],
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'script']],
  });
  assertJsonError(oldestRes, 404, 'PREVIEW_SCRIPT_NOT_FOUND', '超出 64 条上限后最早未消费令牌须被 FIFO 淘汰');

  const newestRes = await rawHttpRequest({
    connectHost: proxy.connectHost,
    connectPort: proxy.port,
    method: 'GET',
    requestTarget: issuedPaths[issuedPaths.length - 1],
    headers: [['Host', proxy.hostHeader], ['Sec-Fetch-Dest', 'script']],
  });
  assert.equal(newestRes.status, 200, '最新签发令牌在上限内应可正常加载');

  // 4. 销毁后原会话代理端口彻底释放
  const prevProxy = { ...proxy };
  const delRes = await srv.api('DELETE', '/api/web-preview/session', { json: { sessionId: session.sessionId } });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.cleared, true);
  await sleep(100);
  assert.equal(await canConnectTcp(prevProxy.connectHost, prevProxy.port), false, '销毁后端口应彻底关闭');
});

test('T16 [§1.1, S5] 缺失/畸形 Host 绝不返 500 与 proxyOrigin 跨源调主应用受保护业务接口及 /ws 全返 403', async () => {
  // 1. 缺失或畸形 Host 请求控制接口绝不返回 500（须 400 或 403）
  const noHostRes = await rawHttpRequest({
    connectHost: '127.0.0.1',
    connectPort: srv.port,
    method: 'GET',
    requestTarget: '/api/web-preview/status',
    headers: [],
  });
  assert.notEqual(noHostRes.status, 500, '缺失 Host 绝不能导致 500');
  assert.ok([400, 403].includes(noHostRes.status), `缺失 Host 应返 400/403，实际 ${noHostRes.status}`);

  const malformedHostRes = await rawHttpRequest({
    connectHost: '127.0.0.1',
    connectPort: srv.port,
    method: 'POST',
    requestTarget: '/api/web-preview/session',
    headers: [
      ['Host', '127.0.0.1:badport::'],
      ['Content-Type', 'application/json'],
      ['Content-Length', String(JSON.stringify({ url: target.localhostOrigin }).length)],
    ],
    rawBody: JSON.stringify({ url: target.localhostOrigin }),
  });
  assert.notEqual(malformedHostRes.status, 500, '畸形 Host 绝不能导致 500');
  assert.ok([400, 403].includes(malformedHostRes.status), `畸形 Host 应返 400/403，实际 ${malformedHostRes.status}`);

  // 2. 启用活跃预览会话后，模拟来自 proxyOrigin 的跨源请求访问主应用受保护接口与 /ws 均返 403
  await openPreview(target.localhostOrigin);

  const crossSessionPost = await srv.api('POST', '/api/web-preview/session', {
    origin: session.proxyOrigin,
    json: { url: target.localhostOrigin },
  });
  assert.equal(crossSessionPost.status, 403, `来自 proxyOrigin 的跨源 POST 控制接口须返 403，实际 ${crossSessionPost.status}`);

  const crossStatusGet = await srv.api('GET', '/api/web-preview/status', {
    origin: session.proxyOrigin,
  });
  assert.equal(crossStatusGet.status, 403, `来自 proxyOrigin 的跨源 GET status 须返 403，实际 ${crossStatusGet.status}`);
  assertNoCors(crossStatusGet, '主应用拒跨源 status');

  const crossSettingsGet = await srv.api('GET', '/api/settings', {
    origin: session.proxyOrigin,
  });
  assert.equal(crossSettingsGet.status, 403, `来自 proxyOrigin 的跨源 GET /api/settings 须返 403，实际 ${crossSettingsGet.status}`);

  const crossWs = await probeWsUpgrade({
    connectHost: '127.0.0.1',
    connectPort: srv.port,
    hostHeader: `127.0.0.1:${srv.port}`,
    path: '/ws',
    origin: session.proxyOrigin,
  });
  assert.notEqual(crossWs.status, 101, '来自 proxyOrigin 的跨源 /ws 握手绝不能返回 101');
  assert.ok(crossWs.status === 403 || crossWs.closed, `来自 proxyOrigin 的跨源 /ws 须被 403 拒绝或关闭，实际 ${JSON.stringify(crossWs)}`);

  await srv.api('DELETE', '/api/web-preview/session');
});
