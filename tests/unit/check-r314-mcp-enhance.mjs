#!/usr/bin/env node
// r314-mcp-light-enhance 白盒单元测试：
// 覆盖 parseMcpServerMessage、extractJsonRpcErrorMessage、probeHttpJsonRpcError（SSRF/3xx/超时/16KB 截断/无凭证）、
// formatPingDetail、buildMcpCommandList（MCP Skills 边界）、filterSlashCommands（冒号后段匹配与排序）。
// Run: node tests/unit/check-r314-mcp-enhance.mjs
import assert from 'node:assert/strict';
import {
  parseMcpServerMessage,
  extractJsonRpcErrorMessage,
  probeHttpJsonRpcError,
} from '../../server/routes/mcp.js';
import { assertPublicBaseURL } from '../../server/routes/settings.js';
import { buildMcpCommandList, MCP_SKILL_DESC } from '../../server/services/native-catalog-parse.js';
import { formatPingDetail } from '../../client/src/utils/mcpPingFormat.js';
import { filterSlashCommands } from '../../client/src/utils/slashCommands.js';

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fail += 1;
    console.log(`  FAIL ${name}\n       ${e?.stack || e?.message || e}`);
  }
}

const ch = (...codes) => String.fromCharCode(...codes);

// ── 1. parseMcpServerMessage ───────────────────────────────────────────
await check('U1 parseMcpServerMessage: 单行提取与双向/C0/C1/零宽字符清洗', () => {
  const raw = `remote-srv:
  Scope: User config
  Type: http
  URL: https://mcp.example.com
  Status: ✘ Failed to connect
  Server message: ${ch(0x202e)}Invalid${ch(0x200b)} API key${ch(0x00, 0x1b, 0x85)}: missing token${ch(0xfeff)}`;
  assert.equal(parseMcpServerMessage(raw), 'Invalid API key: missing token');
});

await check('U2 parseMcpServerMessage: 缩进续行合并，遇空行/同级字段/To remove 停止', () => {
  const raw = `srv:
  Status: ✘ Failed to connect
  Server message: Authentication failed
    Please refresh your OAuth token
    Scope required: read:repo
  Headers:
    Authorization: Bearer secret
  To remove this server, run: claude mcp remove srv`;
  assert.equal(
    parseMcpServerMessage(raw),
    'Authentication failed Please refresh your OAuth token Scope required: read:repo',
  );

  const nextLineOnly = `srv:
  Server message:
    Upstream 503 Service Unavailable

    Should not be included`;
  assert.equal(parseMcpServerMessage(nextLineOnly), 'Upstream 503 Service Unavailable');
});

await check('U3 parseMcpServerMessage: 长度上限 500 字符且不切开代理对；无字段/异常输入返回空串', () => {
  const emoji = ch(0xd83d, 0xde00);
  const longMsg = `  Server message: ${emoji.repeat(520)}`;
  const got = parseMcpServerMessage(longMsg);
  assert.equal(Array.from(got).length, 500);
  assert.ok(got.endsWith(emoji));
  assert.equal(parseMcpServerMessage('  Status: ✓ Connected\n'), '');
  assert.equal(parseMcpServerMessage(''), '');
  assert.equal(parseMcpServerMessage(null), '');
  assert.equal(parseMcpServerMessage(123), '');
});

// ── 2. extractJsonRpcErrorMessage ──────────────────────────────────────
await check('U4 extractJsonRpcErrorMessage: JSON-RPC 2.0 / REST / OAuth / 批量数组 / 正常 result 区分', () => {
  assert.equal(
    extractJsonRpcErrorMessage(
      JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'Token expired' } }),
      'application/json',
    ),
    '[-32001] Token expired',
  );
  assert.equal(
    extractJsonRpcErrorMessage(
      JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Internal error', data: 'db down' } }),
      'application/json',
    ),
    '[-32603] Internal error: db down',
  );
  assert.equal(
    extractJsonRpcErrorMessage(
      JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, data: { message: 'rate limited' } } }),
      'application/json',
    ),
    '[-32000] rate limited',
  );
  assert.equal(
    extractJsonRpcErrorMessage(
      JSON.stringify({ error: 'invalid_token', error_description: 'Access token expired' }),
      'application/json',
    ),
    'invalid_token: Access token expired',
  );
  assert.equal(
    extractJsonRpcErrorMessage(JSON.stringify({ message: 'Forbidden workspace' }), 'application/json'),
    'Forbidden workspace',
  );
  assert.equal(
    extractJsonRpcErrorMessage(
      JSON.stringify([{ jsonrpc: '2.0', id: 1, error: { code: -32600, message: 'Batch bad request' } }]),
      'application/json',
    ),
    '[-32600] Batch bad request',
  );
  // 合法成功响应不应被误当错误原文吐出
  assert.equal(
    extractJsonRpcErrorMessage(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }), 'application/json'),
    '',
  );
});

await check('U5 extractJsonRpcErrorMessage: SSE JSON-RPC 错误体与成功体', () => {
  const sseErr = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"error":{"code":-32002,"message":"Session rejected"}}\n\n';
  assert.equal(extractJsonRpcErrorMessage(sseErr, 'text/event-stream'), '[-32002] Session rejected');
  const sseOk = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05"}}\n\n';
  assert.equal(extractJsonRpcErrorMessage(sseOk, 'text/event-stream'), '');
});

await check('U6 extractJsonRpcErrorMessage: HTML 错误页仅提标题摘要、剥标签且空标题返回空串', () => {
  const html502 = '<!doctype html><html><head><title>502 Bad Gateway</title></head><body><h1>nginx</h1><script>alert(1)</script></body></html>';
  assert.equal(extractJsonRpcErrorMessage(html502, 'text/html; charset=utf-8'), '502 Bad Gateway');
  // 未声明 contentType 但以 <html 开头
  assert.equal(extractJsonRpcErrorMessage('<html><body><h1>503 Service Unavailable</h1></body></html>', ''), '503 Service Unavailable');
  // 空标题/无标题返回空串（由调用方回退 HTTP status）
  assert.equal(extractJsonRpcErrorMessage('<!doctype html><html><head><title>   </title></head><body><div>oops</div></body></html>', 'text/html'), '');
  // title 内嵌标签与双向控制字符必须清洗干净
  const dirtyHtml = `<html><head><title>${ch(0x202e)}<b>403</b> &amp; Denied</title></head></html>`;
  const clean = extractJsonRpcErrorMessage(dirtyHtml, 'text/html');
  assert.ok(!/<[^>]+>/.test(clean));
  assert.ok(!clean.includes(ch(0x202e)));
  assert.match(clean, /403.*& Denied/);
});

await check('U7 extractJsonRpcErrorMessage: 纯文本清洗与 ≤300 字符截断', () => {
  const longText = `${ch(0x202e)}${'A'.repeat(400)}`;
  const got = extractJsonRpcErrorMessage(longText, 'text/plain');
  assert.equal(got.length, 300);
  assert.ok(!got.includes(ch(0x202e)));
  assert.equal(extractJsonRpcErrorMessage('', 'text/plain'), '');
  assert.equal(extractJsonRpcErrorMessage(null, 'text/plain'), '');
});

// ── 3. probeHttpJsonRpcError（SSRF / 3xx / 超时 / 16KB 截断 / 无凭证）──
await check('U8 probeHttpJsonRpcError: SSRF 拦截（内网/云元数据/公网 http）绝不调用 fetch', async () => {
  let fetchCalled = 0;
  const fakeFetch = async () => { fetchCalled += 1; throw new Error('should not fetch'); };
  for (const blockedUrl of [
    'http://169.254.169.254/latest/meta-data/',
    'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.1/mcp',
    'https://192.168.1.1/mcp',
    'http://example.com/mcp',
    'file:///etc/passwd',
  ]) {
    const msg = await probeHttpJsonRpcError(blockedUrl, {
      fetchImpl: fakeFetch,
      assertUrl: assertPublicBaseURL,
    });
    assert.equal(msg, '', `${blockedUrl} 应被 SSRF 拦截并返回空串`);
  }
  assert.equal(fetchCalled, 0, 'SSRF 拦截后绝不能发出任何 fetch');
});

await check('U9 probeHttpJsonRpcError: 3xx 重定向不跟随且取消响应体返回空串；请求无凭证', async () => {
  let seenInit = null;
  let cancelled = false;
  const fakeFetch = async (_url, init) => {
    seenInit = init;
    return {
      status: 302,
      ok: false,
      headers: new Headers({ location: 'http://169.254.169.254/secret' }),
      body: { cancel: async () => { cancelled = true; } },
    };
  };
  const msg = await probeHttpJsonRpcError('http://127.0.0.1:19999/mcp', {
    fetchImpl: fakeFetch,
    assertUrl: assertPublicBaseURL,
  });
  assert.equal(msg, '');
  assert.equal(cancelled, true);
  assert.equal(seenInit.method, 'POST');
  assert.equal(seenInit.redirect, 'manual');
  assert.equal(seenInit.headers.Authorization, undefined);
  assert.equal(seenInit.headers.Cookie, undefined);
});

await check('U10 probeHttpJsonRpcError: 超时由 AbortController 中止返回空串', async () => {
  let aborted = false;
  const fakeFetch = async (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      aborted = true;
      reject(new DOMException('Aborted', 'AbortError'));
    });
  });
  const t0 = Date.now();
  const msg = await probeHttpJsonRpcError('http://127.0.0.1:19999/slow', {
    fetchImpl: fakeFetch,
    assertUrl: assertPublicBaseURL,
    timeoutMs: 120,
  });
  assert.equal(msg, '');
  assert.equal(aborted, true);
  assert.ok(Date.now() - t0 < 2000, '应在超时窗口内快速中止');
});

await check('U11 probeHttpJsonRpcError: 响应体超 16KB 流式截断并取消后续读取', async () => {
  let reads = 0;
  let cancelled = false;
  const chunk = new Uint8Array(8192).fill(65); // 'A' * 8192
  const fakeFetch = async () => ({
    status: 500,
    ok: false,
    headers: new Headers({ 'content-type': 'text/plain' }),
    body: {
      getReader() {
        return {
          async read() {
            reads += 1;
            if (reads > 20) return { done: true, value: undefined };
            return { done: false, value: chunk };
          },
          async cancel() { cancelled = true; },
        };
      },
    },
  });
  const msg = await probeHttpJsonRpcError('http://127.0.0.1:19999/huge', {
    fetchImpl: fakeFetch,
    assertUrl: assertPublicBaseURL,
  });
  assert.equal(reads, 2, '16KB 上限应只读 2 个 8KB 分片即停止');
  assert.equal(cancelled, true);
  assert.equal(msg.length, 300);
});

await check('U12 probeHttpJsonRpcError: HTTP 200 JSON-RPC error 透出、HTTP 200 纯文本忽略、空 HTML 退回 HTTP status', async () => {
  const msg200Err = await probeHttpJsonRpcError('http://127.0.0.1:19999/e', {
    assertUrl: assertPublicBaseURL,
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } }),
    }),
  });
  assert.equal(msg200Err, '[-32601] Method not found');

  const msg200Plain = await probeHttpJsonRpcError('http://127.0.0.1:19999/ok', {
    assertUrl: assertPublicBaseURL,
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'text/plain' }),
      text: async () => 'OK',
    }),
  });
  assert.equal(msg200Plain, '');

  const msgEmptyHtml = await probeHttpJsonRpcError('http://127.0.0.1:19999/h', {
    assertUrl: assertPublicBaseURL,
    fetchImpl: async () => ({
      status: 503,
      ok: false,
      headers: new Headers({ 'content-type': 'text/html' }),
      text: async () => '<!doctype html><html><head><title></title></head><body></body></html>',
    }),
  });
  assert.equal(msgEmptyHtml, 'HTTP 503');
});

// ── 4. formatPingDetail ───────────────────────────────────────────────
await check('U13 formatPingDetail: 覆盖 ok / 仅 serverMessage / 仅 stderr / 两者并存 / 双空兜底', () => {
  assert.equal(
    formatPingDetail({ status: 'ok', ms: 18, httpStatus: null, detail: 'connected', serverMessage: '', stderr: '' }),
    '18ms · connected',
  );
  const both = formatPingDetail({
    status: 'error',
    ms: 95,
    httpStatus: 403,
    detail: 'Failed to connect',
    serverMessage: 'Forbidden',
    stderr: 'process exited 1',
  });
  assert.match(both, /服务端返回：Forbidden/);
  assert.match(both, /process exited 1/);
  assert.ok(!both.includes('未捕获到子进程报错'));

  const onlyStderr = formatPingDetail({
    status: 'error',
    ms: 50,
    detail: 'Failed',
    serverMessage: '',
    stderr: 'ENOENT uvx',
  });
  assert.match(onlyStderr, /ENOENT uvx/);
  assert.ok(!onlyStderr.includes('未捕获到子进程报错'));
  assert.ok(!onlyStderr.includes('服务端返回'));
});

// ── 5. buildMcpCommandList MCP Skills 边界 ─────────────────────────────
await check('U14 buildMcpCommandList: MCP Skills 边界过滤、去重、保留元数据与空 opts 兼容', () => {
  const raw = [
    { name: 'github:review', description: 'Review PR', argumentHint: '<pr>', aliases: ['gh-rev'] },
    { name: '/github:review', description: 'Duplicate should be ignored' },
    { name: 'srv:bad skill', description: 'Has space' },
    { name: ':empty-server', description: 'Missing server' },
    { name: 'empty-skill:', description: 'Missing skill' },
    { name: 'a::b', description: 'Empty segment' },
    { name: 'u:cmd', description: `User skill (user)${ch(0x202e)}` },
    { name: 'p:cmd', description: 'Project skill (project)  ' },
    { name: 'plug:skill', description: 'Plugin skill' },
    { name: 'base:cmd', description: 'Already in base' },
    { name: 'builtin:cmd', description: 'Builtin', builtin: true },
    { name: 'notion:search', description: '' },
  ];
  // 空对象 {} 未提供上下文 → 保持旧行为（返回空）
  assert.deepEqual(buildMcpCommandList(raw, {}), []);
  const res = buildMcpCommandList(raw, {
    pluginNames: new Set(['plug']),
    baseCommandNames: new Set(['base:cmd']),
  });
  assert.deepEqual(res.map((c) => c.name), ['/github:review', '/notion:search']);
  assert.equal(res[0].mcpKind, 'skill');
  assert.equal(res[0].argumentHint, '<pr>');
  assert.deepEqual(res[0].aliases, ['gh-rev']);
  assert.equal(res[1].desc, MCP_SKILL_DESC);
});

// ── 6. filterSlashCommands 冒号后段匹配与排序稳定性 ────────────────────
await check('U15 filterSlashCommands: 冒号后段匹配、整串优先、第三方沉底且同组保序不改原数组', () => {
  const src = [
    { name: '/github:deploy', requiresAnthropic: false },
    { name: '/cost:deploy', requiresAnthropic: 'full' },
    { name: '/deploy', requiresAnthropic: false },
    { name: '/linear:deploy-prod', requiresAnthropic: false },
    { name: '/deploy-local', requiresAnthropic: false },
  ];
  const snap = src.map((c) => c.name);
  const got = filterSlashCommands(src, '/DEP', false);
  // 未阻止组：整串前缀 (/deploy, /deploy-local) 优先于 冒号后段 (/github:deploy, /linear:deploy-prod)；
  // 已阻止组：/cost:deploy 沉底
  assert.deepEqual(got.map((c) => c.name), [
    '/deploy',
    '/deploy-local',
    '/github:deploy',
    '/linear:deploy-prod',
    '/cost:deploy',
  ]);
  assert.strictEqual(got[0], src[2], '不克隆原对象');
  assert.deepEqual(src.map((c) => c.name), snap, '不修改入参数组');
});

console.log(`check-r314-mcp-enhance: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
