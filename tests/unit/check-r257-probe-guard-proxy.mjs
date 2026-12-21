#!/usr/bin/env node
// r257 (R181-1 + R181-2) 锁定测试:
// 1. R181-1: fetchFollowSameOriginOnce 同源第二跳前调用 beforeHop 重过内网守卫,抛错即止、不发第二跳;
//    settings.js(tryFetchModels / testProviderConnection)与 image.js(fetchGeminiModels)均接入 beforeHop,
//    且 tryFetchModels 对守卫 400 错直接抛出不吞进 lastErr。
// 2. R181-2: POST /api/image-providers/fetch-models 非 gemini 协议(openai / chat / 借用态切协议)同样走代理。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const TMP_HOME = mkdtempSync(join(tmpdir(), 'cgui-r257-home-'));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME;

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { fetchFollowSameOriginOnce } = await import('../../server/utils/probe-fetch.js');

function fakeResponse(status, location) {
  const headers = new Headers();
  if (location !== undefined) headers.set('location', location);
  const body = { cancelled: 0, cancel() { this.cancelled += 1; return Promise.resolve(); } };
  return { status, ok: status >= 200 && status < 300, headers, body };
}

// ── 1. R181-1: fetchFollowSameOriginOnce beforeHop 契约 ────────────────────────
{
  const A = 'http://127.0.0.1:6801';
  const calls = [];
  const hops = [];
  const guardErr = Object.assign(new Error('禁止访问内网地址'), { status: 400 });
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return calls.length === 1 ? fakeResponse(302, '/v1/models/next') : fakeResponse(200);
  };
  await assert.rejects(
    fetchFollowSameOriginOnce(`${A}/v1/models`, { headers: { 'x-api-key': 'sk-1' } }, {
      fetchImpl,
      beforeHop: async (nextUrl) => { hops.push(nextUrl); throw guardErr; },
    }),
    (e) => e === guardErr,
    'R181-1: beforeHop 抛错须原样向上抛',
  );
  assert.deepEqual(hops, [`${A}/v1/models/next`], 'R181-1: beforeHop 收到解析后的同源第二跳 URL');
  assert.equal(calls.length, 1, 'R181-1: beforeHop 拒绝后绝不发第二跳请求');
}
{
  const A = 'http://127.0.0.1:6801';
  const calls = [];
  const hops = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return calls.length === 1 ? fakeResponse(301, '/v1/models/') : fakeResponse(200);
  };
  const got = await fetchFollowSameOriginOnce(`${A}/v1/models`, {}, {
    fetchImpl,
    beforeHop: async (nextUrl) => { hops.push(nextUrl); },
  });
  assert.equal(got.response?.status, 200, 'R181-1: beforeHop 放行时正常发第二跳');
  assert.deepEqual(hops, [`${A}/v1/models/`]);
  assert.equal(calls.length, 2);
}
{
  const A = 'http://127.0.0.1:6801';
  const hops = [];
  const got = await fetchFollowSameOriginOnce(`${A}/v1/models`, {}, {
    fetchImpl: async () => fakeResponse(302, 'http://evil.example.com/v1/models'),
    beforeHop: async (nextUrl) => { hops.push(nextUrl); },
  });
  assert.equal(got.refused?.reason, 'cross-host');
  assert.equal(hops.length, 0, 'R181-1: 跨源拒绝时不调 beforeHop');
}

// ── 2. R181-1: 3 处调用点均传入 beforeHop 且 tryFetchModels 不吞 400 守卫错 ────
{
  const settingsSrc = readFileSync(join(REPO, 'server/routes/settings.js'), 'utf8');
  const imageSrc = readFileSync(join(REPO, 'server/routes/image.js'), 'utf8');
  const sMatches = settingsSrc.match(/beforeHop\s*:\s*\(\s*\w+\s*\)\s*=>\s*assertPublicBaseURL\(\s*\w+\s*\)/g) || [];
  assert.ok(sMatches.length >= 2, `R181-1: settings.js 两处探测(tryFetchModels + testProviderConnection)均须传 beforeHop, 实得 ${sMatches.length}`);
  const iMatches = imageSrc.match(/beforeHop\s*:\s*\(\s*\w+\s*\)\s*=>\s*assertPublicBaseURL\(\s*\w+\s*\)/g) || [];
  assert.ok(iMatches.length >= 1, `R181-1: image.js fetchGeminiModels 须传 beforeHop, 实得 ${iMatches.length}`);
  const fnStart = settingsSrc.indexOf('async function tryFetchModels');
  const fnEnd = settingsSrc.indexOf('\n// ', fnStart + 100);
  const tryBody = settingsSrc.slice(fnStart, fnEnd > fnStart ? fnEnd : fnStart + 2500);
  assert.match(tryBody, /e\?\.status\s*===\s*400[\s\S]{0,40}throw\s+e/, 'R181-1: tryFetchModels 遇到 400 守卫错误须直接抛出,不得吞进 lastErr');
}

// ── 3. R181-2: 生图非 gemini 协议拉取模型列表走代理 ────────────────────────────
const express = (await import('express')).default;
const imageRouter = (await import('../../server/routes/image.js')).default;
const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/api', imageRouter);

let proxyHits = [];
let upstreamHits = 0;
// 假上游:真正提供 /v1/models JSON,监听独立端口
const fakeUpstream = createServer((req, res) => {
  upstreamHits += 1;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ data: [{ id: 'proxied-model-1' }, { id: 'proxied-model-2' }] }));
});
await new Promise((r) => { fakeUpstream.listen(0, '127.0.0.1', () => r()); });
const REAL_UP_PORT = fakeUpstream.address().port;

// 假代理:同时支持 HTTP 明文代理与 undici@^7 ProxyAgent 默认发起的 HTTP CONNECT 隧道;
// 将不可直连的 DEAD_PORT 目标经代理桥接到 fakeUpstream,从而既证"直连必败"又证"经代理必通"
const proxyServer = createServer((req, res) => {
  proxyHits.push({ mode: 'http', url: req.url });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ data: [{ id: 'proxied-model-1' }, { id: 'proxied-model-2' }] }));
});
proxyServer.on('connect', (req, clientSock, head) => {
  proxyHits.push({ mode: 'connect', url: req.url });
  const upSock = netConnect(REAL_UP_PORT, '127.0.0.1', () => {
    clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) upSock.write(head);
    upSock.pipe(clientSock);
    clientSock.pipe(upSock);
  });
  upSock.on('error', () => { try { clientSock.destroy(); } catch {} });
  clientSock.on('error', () => { try { upSock.destroy(); } catch {} });
});

const apiServer = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
await new Promise((r) => { const s = proxyServer.listen(0, '127.0.0.1', () => r(s)); });
const API_BASE = `http://127.0.0.1:${apiServer.address().port}`;
const PROXY_URL = `http://127.0.0.1:${proxyServer.address().port}`;

// 一个不可直连的 127.0.0.1 未监听端口作为上游:如果没走代理必报 ECONNREFUSED,走了代理就能收到 proxied-model-*
const deadServer = await new Promise((r) => { const s = createServer().listen(0, '127.0.0.1', () => r(s)); });
const DEAD_PORT = deadServer.address().port;
await new Promise((r) => deadServer.close(r));
const UPSTREAM_BASE = `http://127.0.0.1:${DEAD_PORT}/v1`;

const postJson = async (path, body) => {
  const r = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, text, json };
};

try {
  // 3.1 表单态 openai 协议带 proxyUrl → 经代理成功拉到模型列表
  proxyHits = [];
  const r1 = await postJson('/api/image-providers/fetch-models', {
    baseURL: UPSTREAM_BASE,
    apiKey: 'sk-r257-openai-key',
    protocol: 'openai',
    proxyUrl: PROXY_URL,
  });
  assert.equal(r1.status, 200, `R181-2: openai 表单态应经代理成功, 实得 ${r1.status} ${r1.text}`);
  assert.deepEqual(r1.json?.models, ['proxied-model-1', 'proxied-model-2']);
  assert.ok(proxyHits.length >= 1, 'R181-2: openai 请求确实打到了代理服务器');
  assert.ok(proxyHits.some((h) => String(h.url).includes(String(DEAD_PORT))), 'R181-2: 代理收到目标上游端口');

  // 3.2 表单态 chat 协议带 proxyUrl → 同样经代理(或复用已建代理隧道)成功到达假上游
  const before2 = upstreamHits;
  const r2 = await postJson('/api/image-providers/fetch-models', {
    baseURL: UPSTREAM_BASE,
    apiKey: 'sk-r257-chat-key',
    protocol: 'chat',
    proxyUrl: PROXY_URL,
  });
  assert.equal(r2.status, 200, `R181-2: chat 表单态应经代理成功, 实得 ${r2.status} ${r2.text}`);
  assert.deepEqual(r2.json?.models, ['proxied-model-1', 'proxied-model-2']);
  assert.ok(upstreamHits > before2, 'R181-2: chat 请求经代理隧道到达假上游');

  // 3.3 已保存带 proxyUrl 的 gemini provider,借用 Key 且表单临时切到 openai → 走已保存代理
  const saved = await postJson('/api/image-providers', {
    name: 'saved-gem-proxy',
    protocol: 'gemini',
    baseURL: UPSTREAM_BASE,
    apiKey: 'sk-r257-saved-secret',
    model: 'gemini-3-pro-image',
    proxyUrl: PROXY_URL,
    savePath: TMP_HOME,
  });
  assert.equal(saved.status, 200, `保存测试 provider 失败: ${saved.text}`);
  const savedId = saved.json?.provider?.id || saved.json?.id;
  assert.ok(savedId, `未返回已保存 provider id: ${saved.text}`);
  const before3 = upstreamHits;
  const r3 = await postJson('/api/image-providers/fetch-models', {
    id: savedId,
    protocol: 'openai',
  });
  assert.equal(r3.status, 200, `R181-2: 借用态切 openai 应走已保存代理, 实得 ${r3.status} ${r3.text}`);
  assert.deepEqual(r3.json?.models, ['proxied-model-1', 'proxied-model-2']);
  assert.ok(upstreamHits > before3, 'R181-2: 借用态确实经已保存代理隧道到达假上游');
  assert.ok(!r3.text.includes('sk-r257-saved-secret'), 'R181-2: 响应不泄露已保存密钥');
} finally {
  await new Promise((r) => apiServer.close(r));
  await new Promise((r) => proxyServer.close(r));
  await new Promise((r) => fakeUpstream.close(r));
  rmSync(TMP_HOME, { recursive: true, force: true });
}

console.log('check-r257-probe-guard-proxy: PASS');
