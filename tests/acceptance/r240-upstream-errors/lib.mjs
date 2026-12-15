// r240-upstream-errors 套件公共件:隔离环境、假服务商、向代理发请求、真实命令行沙箱、断言小工具。
// 端口只用 7751-7759:7751 OpenAI 转换代理 / 7752 Anthropic 格式代理 / 7753 OpenAI 假服务商 / 7754 Anthropic 假中转站 / 7755 带自签证书的假服务商 / 7759 无人监听。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns';
import { execFileSync, spawn } from 'node:child_process';

export const P = { oaProxy: 7751, anProxy: 7752, oaUp: 7753, anUp: 7754, tlsUp: 7755, dead: 7759 };
export const MODEL = 'probe-model-1';

// ---- 隔离:先于任何代理模块导入;家目录与工作区在系统临时目录的物理路径下 ----
export const ROOT = process.env.R240_ROOT || fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'r240-')));
export const HOME = path.join(ROOT, 'home');
fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true });
fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED']) delete process.env[k];
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
process.env.NO_PROXY = '127.0.0.1,localhost';
process.env.no_proxy = '127.0.0.1,localhost';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 假服务商 ----
// handler(req, res, rec) 由用例设定;rec = { url, method, headers, body(Buffer), json, at, closedAt }
export async function startUpstream(port, { tls } = {}) {
  const requests = [];
  let handler = (req, res) => { res.statusCode = 404; res.end('no handler'); };
  const onReq = (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      let json; try { json = JSON.parse(body.toString('utf8')); } catch { /* 非 JSON */ }
      const rec = { url: req.url, method: req.method, headers: req.headers, body, json, at: Date.now(), closedAt: null };
      requests.push(rec);
      req.socket.once('close', () => { rec.closedAt = Date.now(); });
      try { await handler(req, res, rec); } catch (e) { console.error('[r240 假服务商] handler 出错', e); try { res.destroy(); } catch { /* 忽略 */ } }
    });
  };
  const server = tls ? https.createServer(tls, onReq) : http.createServer(onReq);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return {
    port, requests,
    set(fn) { handler = fn; requests.length = 0; },
    clear() { requests.length = 0; },
    close() { server.closeAllConnections?.(); server.close(); },
  };
}

/** 一次性回复:状态码 + 正文 + Content-Type(null 表示不带) */
export function send(res, status, body = '', contentType = 'application/json', extra = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const headers = { connection: 'close', ...extra };
  if (status !== 204) headers['content-length'] = String(payload.length);
  if (contentType) headers['content-type'] = contentType;
  res.writeHead(status, headers);
  res.end(status === 204 ? undefined : payload);
}
export const replyWith = (status, body, contentType, extra) => (req, res) => send(res, status, body, contentType, extra);
/** 把收到的凭证取出来:x-api-key 与 Authorization(去掉 Bearer 前缀) */
export function credsOf(rec) {
  const out = [];
  if (rec.headers['x-api-key']) out.push(String(rec.headers['x-api-key']));
  if (rec.headers.authorization) out.push(String(rec.headers.authorization).replace(/^Bearer\s+/i, ''));
  return [...new Set(out)];
}

// ---- 向代理发请求 ----
export async function post(port, { path: urlPath = '/v1/messages', body, headers = {}, signal, timeoutMs = 40000 } = {}) {
  const t0 = Date.now();
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  let res; let buf;
  try {
    res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': 'client-side-dummy-key', ...headers },
      body: payload,
      signal: signal ?? AbortSignal.timeout(timeoutMs),
    });
    buf = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    assert.fail(`向代理 :${port} 发请求没拿到完整响应(${Date.now() - t0}ms):${e?.name}: ${e?.message}`);
  }
  const text = buf.toString('utf8');
  let json; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, headers: res.headers, buf, text, json, ms: Date.now() - t0 };
}
export const msgBody = ({ stream = false, text = '你好' } = {}) => ({ model: MODEL, max_tokens: 64, stream, messages: [{ role: 'user', content: text }] });
export const oaPost = (stream = false, req = {}) => post(P.oaProxy, { path: '/v1/messages', body: msgBody({ stream }), ...req });
export const anPost = (stream = false, req = {}) => post(P.anProxy, { path: '/v1/messages?beta=true', body: msgBody({ stream }), ...req });

// ---- SSE ----
export function parseSse(text) {
  const events = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let event = null; const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (event === null && dataLines.length === 0) continue;
    const raw = dataLines.join('\n'); let data = raw; try { data = JSON.parse(raw); } catch { /* 保留原文 */ }
    events.push({ event, data });
  }
  return events;
}
export const dataLine = (obj) => `data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`;
export const oaChunk = (delta, finish = null, extra = {}) => dataLine({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
export const SSE = 'text/event-stream';

// ---- 断言 ----
export function assertErr(r, { status, retry, includes = [], excludes = [], prefix, exact, errType }, label) {
  assert.equal(r.status, status, `${label}:状态应为 ${status},实际 ${r.status},体:${r.text.slice(0, 200)}`);
  const h = r.headers.get('x-should-retry');
  if (retry === 'false') assert.equal(h, 'false', `${label}:x-should-retry 应为 false,实际 ${h}`);
  else assert.equal(h, null, `${label}:不应带 x-should-retry,实际 ${h}`);
  assert.match(r.headers.get('content-type') ?? '', /^application\/json/, `${label}:Content-Type 应为 application/json,实际 ${r.headers.get('content-type')}`);
  assert.ok(r.json, `${label}:体应是 JSON,实际 ${r.text.slice(0, 200)}`);
  assert.equal(r.json.type, 'error', `${label}:体 type 应为 error`);
  const m = r.json.error?.message;
  assert.equal(typeof m, 'string', `${label}:error.message 应是字符串`);
  if (errType) assert.equal(r.json.error.type, errType, `${label}:error.type 应为 ${errType},实际 ${r.json.error.type}`);
  if (prefix) assert.ok(m.startsWith(prefix), `${label}:message 应以「${prefix}」开头,实际:${m.slice(0, 120)}`);
  if (exact !== undefined) assert.equal(m, exact, `${label}:message 应恰为「${exact}」`);
  for (const s of includes) assert.ok(m.includes(s), `${label}:message 应含「${s}」,实际:${m.slice(0, 200)}`);
  for (const s of excludes) assert.ok(!m.includes(s), `${label}:message 不应含「${s}」,实际:${m.slice(0, 200)}`);
  return m;
}
export const UNRECOGNIZED = '上游返回了无法识别的响应(HTTP 200):';
/** 文本里不出现 secret 的任何连续 n 字(secret 不足 n 字时看整个 secret) */
export function assertNoWindows(text, secret, label, n = 8) {
  const w = Math.min(n, secret.length);
  for (let i = 0; i + w <= secret.length; i++) {
    const piece = secret.slice(i, i + w);
    assert.ok(!text.includes(piece), `${label}:返回内容里出现了凭证片段「${piece}」(凭证第 ${i} 位起 ${w} 字)`);
  }
}

// ---- 制造连不上的各类错误 ----
export function installDnsFailure(hostname) {
  const orig = dns.lookup;
  const state = { hits: 0 };
  dns.lookup = function patched(host, ...rest) {
    if (host === hostname) {
      state.hits++;
      const cb = rest[rest.length - 1];
      const err = Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname: host, errno: -3008 });
      return process.nextTick(() => cb(err));
    }
    return orig.call(this, host, ...rest);
  };
  return state;
}
export function makeSelfSignedCert() {
  const dir = path.join(ROOT, 'cert'); fs.mkdirSync(dir, { recursive: true });
  const key = path.join(dir, 'k.pem'); const crt = path.join(dir, 'c.pem');
  execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(crt) };
}

// ---- 真实命令行(sandbox-exec:只放行本机回环上的代理端口,隔离家目录,工作目录 /var/empty,假 Key) ----
export function findCli() {
  if (process.env.R240_CLAUDE_BIN) return process.env.R240_CLAUDE_BIN;
  for (const d of (process.env.PATH || '').split(':')) { const p = path.join(d, 'claude'); if (d && fs.existsSync(p)) return p; }
  throw new Error('环境不满足:找不到真实命令行 claude(可用 R240_CLAUDE_BIN 指定)');
}
export function requireSandbox() {
  if (!fs.existsSync('/usr/bin/sandbox-exec')) throw new Error('环境不满足:没有 /usr/bin/sandbox-exec,拒绝裸跑真实命令行');
}
/** 返回 { code, events, retries, result(result 事件), resultText, resultMs(从发出到看到 result 行), stderr } */
export function runCli({ proxyPort, prompt = '你好', maxRetries = 5, timeoutSec = 110 }) {
  requireSandbox();
  const bin = findCli();
  const profile = `(version 1)\n(allow default)\n(deny network-outbound (remote ip "*:*"))\n(allow network-outbound (remote ip "localhost:${P.oaProxy}"))\n(allow network-outbound (remote ip "localhost:${P.anProxy}"))\n`;
  const env = {
    HOME, USERPROFILE: HOME, PATH: `/usr/bin:/bin:/usr/sbin:/sbin:${path.dirname(process.execPath)}:${path.dirname(bin)}`, TMPDIR: `${path.join(ROOT, 'tmp')}/`,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${proxyPort}`, ANTHROPIC_API_KEY: 'sk-ant-fake-r240-0000', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_MAX_RETRIES: String(maxRetries),
  };
  const t0 = Date.now();
  return new Promise((resolve) => {
    const p = spawn('/usr/bin/sandbox-exec', ['-p', profile, '/usr/bin/perl', '-e', `alarm ${timeoutSec}; exec @ARGV`, bin, '-p', prompt, '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-4-5'], { cwd: '/var/empty', env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = ''; const events = [];
    p.stdout.on('data', (d) => {
      out += d; let i;
      while ((i = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, i); out = out.slice(i + 1);
        try { const ev = JSON.parse(line); ev.__ms = Date.now() - t0; events.push(ev); } catch { /* 非 JSON 行 */ }
      }
    });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => {
      const result = events.find((e) => e.type === 'result');
      resolve({ code, events, retries: events.filter((e) => e.type === 'system' && e.subtype === 'api_retry').length, result, resultText: String(result?.result ?? ''), resultMs: result?.__ms ?? null, stderr: err });
    });
  });
}
