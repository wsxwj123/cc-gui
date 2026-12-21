// r255-proxy-hardening 黑盒验收公共工具：假上游、真实 HTTP 客户端、SSE 解析、脱敏与协议断言。
// 仅调用公开代理入口与外部 HTTP/SSE 协议，不访问任何内部实现细节。
import assert from 'node:assert/strict';
import http from 'node:http';
import { performance } from 'node:perf_hooks';

export const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
export const MODEL = 'r255-probe-model';
export const SSE_CT = 'text/event-stream';
export const CLIENT_DUMMY_KEY = 'client-placeholder-no-overlap-xyzuvw';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function assertSafePort(port, label) {
  const n = Number(port);
  assert.ok(Number.isInteger(n) && n > 0 && n < 65536, `${label}: 端口应为合法正整数，实际 ${port}`);
  assert.ok(!PROTECTED_PORTS.has(n), `${label}: 严禁使用受保护端口 ${n}`);
  return n;
}

// 隔离代理环境变量，确保本机回环请求直连
export function scrubProxyEnv() {
  for (const k of [
    'http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY',
    'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED',
  ]) {
    delete process.env[k];
  }
  process.env.NO_PROXY = '127.0.0.1,localhost';
  process.env.no_proxy = '127.0.0.1,localhost';
}

/**
 * 启动随机空闲端口的本地 HTTP 假上游。
 * handler(req, res, rec) 中 rec 包含：{ url, method, headers, body, json, at, closedAt, waitClosed(ms) }
 */
export async function startUpstream() {
  const requests = [];
  const sockets = new Set();
  const timers = new Set();
  let handler = (req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain', connection: 'close' });
    res.end('no handler');
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      let json;
      try { json = JSON.parse(body.toString('utf8')); } catch { /* 非 JSON */ }
      let resolveClosed;
      const closedPromise = new Promise((r) => { resolveClosed = r; });
      const rec = {
        url: req.url,
        method: req.method,
        headers: req.headers,
        body,
        json,
        at: performance.now(),
        closedAt: null,
        waitClosed(timeoutMs = 1500) {
          if (rec.closedAt !== null) return Promise.resolve(rec.closedAt);
          return Promise.race([
            closedPromise,
            sleep(timeoutMs).then(() => rec.closedAt),
          ]);
        },
      };
      const markClosed = () => {
        if (rec.closedAt === null) {
          rec.closedAt = performance.now();
          resolveClosed(rec.closedAt);
        }
      };
      req.socket.once('close', markClosed);
      res.once('close', () => {
        if (!res.writableEnded) markClosed();
      });
      requests.push(rec);
      try {
        await handler(req, res, rec);
      } catch {
        try { res.destroy(); } catch { /* 忽略 */ }
      }
    });
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = assertSafePort(server.address().port, '假上游');

  return {
    port,
    requests,
    trackTimer(t) {
      timers.add(t);
      return t;
    },
    clearTimers() {
      for (const t of timers) clearInterval(t);
      timers.clear();
    },
    set(fn) {
      this.clearTimers();
      handler = fn;
      requests.length = 0;
    },
    clear() {
      requests.length = 0;
    },
    async close() {
      this.clearTimers();
      for (const s of sockets) {
        try { s.destroy(); } catch { /* 忽略 */ }
      }
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** 一次性回复，带 connection: close 便于准确观测连接释放 */
export function sendOnce(res, status, body = '', contentType = 'application/json', extra = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const headers = { connection: 'close', ...extra };
  if (status !== 204) headers['content-length'] = String(payload.length);
  if (contentType) headers['content-type'] = contentType;
  res.writeHead(status, headers);
  res.end(status === 204 ? undefined : payload);
}

/** 处理 backpressure 的安全写入；连接已关闭时返回 false */
export async function writeChunk(res, chunk) {
  if (res.destroyed || res.writableEnded) return false;
  let ok;
  try {
    ok = res.write(chunk);
  } catch {
    return false;
  }
  if (ok) return true;
  return await new Promise((resolve) => {
    const onDrain = () => { cleanup(); resolve(true); };
    const onClose = () => { cleanup(); resolve(false); };
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onClose);
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onClose);
  });
}

/** 提取上游实际收到的认证凭证（x-api-key 与 Authorization 去 Bearer 前缀） */
export function credsOf(rec) {
  const out = [];
  if (rec.headers['x-api-key']) out.push(String(rec.headers['x-api-key']));
  if (rec.headers.authorization) {
    out.push(String(rec.headers.authorization).replace(/^Bearer\s+/i, ''));
  }
  return [...new Set(out)];
}

/** 构造标准 Anthropic messages 请求体 */
export const msgBody = ({ stream = false, text = '你好' } = {}) => ({
  model: MODEL,
  max_tokens: 64,
  stream,
  messages: [{ role: 'user', content: text }],
});

/** 通过原生 node:http 向本地代理发真实 POST 请求 */
export function httpPost(port, {
  path = '/v1/messages',
  body,
  headers = {},
  timeoutMs = 20000,
  onFirstChunk,
} = {}) {
  const payload = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  const t0 = performance.now();

  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request({
      host: '127.0.0.1',
      port,
      agent: false,
      method: 'POST',
      path,
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-api-key': CLIENT_DUMMY_KEY,
        'content-length': String(payload.length),
        connection: 'close',
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      let sawChunk = false;
      res.on('data', (c) => {
        chunks.push(c);
        if (!sawChunk) {
          sawChunk = true;
          if (onFirstChunk) {
            try { onFirstChunk({ req, res, firstChunk: c }); } catch { /* 忽略 */ }
          }
        }
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          buf,
          text,
          json,
          ms: performance.now() - t0,
        });
      });
      res.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy(new Error(`请求 :${port}${path} 超时 (${timeoutMs}ms)`));
      reject(new Error(`请求 :${port}${path} 超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    req.end(payload);
  });
}

/** 构造 Anthropic SSE 事件文本 */
export const anEvent = (name, data) =>
  `event: ${name}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;

export const anMessageStart = (id = 'msg_r255_1') =>
  anEvent('message_start', {
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model: MODEL,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 4, output_tokens: 1 },
    },
  });

export const anNormalTail = (text = '好的') =>
  anEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  + anEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
  + anEvent('content_block_stop', { type: 'content_block_stop', index: 0 })
  + anEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } })
  + anEvent('message_stop', { type: 'message_stop' });

/** 构造 OpenAI SSE chunk */
export const oaData = (obj) => `data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`;
export const oaChunk = (delta, finish = null, extra = {}) => oaData({
  id: 'chatcmpl_r255',
  object: 'chat.completion.chunk',
  created: 1700000000,
  model: MODEL,
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...extra,
});

/** 解析 SSE 文本（支持 \n\n、\r\n\r\n、\r\r 与混合空行分隔） */
export function parseSse(text) {
  const events = [];
  const blocks = text.split(/(?:\r\n|\r|\n)(?:\r\n|\r|\n)/);
  for (const rawBlock of blocks) {
    if (!rawBlock.trim()) continue;
    let event = null;
    const dataLines = [];
    for (const line of rawBlock.split(/\r\n|\r|\n/)) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) {
        const v = line.slice(5);
        dataLines.push(v.startsWith(' ') ? v.slice(1) : v);
      }
    }
    if (event === null && dataLines.length === 0) continue;
    const rawData = dataLines.join('\n');
    let data = rawData;
    try { data = JSON.parse(rawData); } catch { /* 保留原文 */ }
    events.push({ event, data, rawData, rawBlock });
  }
  return events;
}

/** 断言未发响应头时的标准 Anthropic 错误 JSON 契约 */
export function assertJsonErr(r, { status, retry, errType, includes = [], excludes = [], exact }, label) {
  assert.equal(r.status, status, `${label}: 状态码应为 ${status}，实际 ${r.status}，体: ${r.text.slice(0, 260)}`);
  const h = r.headers['x-should-retry'] ?? null;
  if (retry === 'false') {
    assert.equal(h, 'false', `${label}: x-should-retry 应为 false，实际 ${h}`);
  } else if (retry === null) {
    assert.equal(h, null, `${label}: 不应带 x-should-retry，实际 ${h}`);
  }
  const ct = String(r.headers['content-type'] ?? '');
  assert.match(ct, /^application\/json/i, `${label}: Content-Type 应为 application/json，实际 ${ct}`);
  assert.ok(r.json && typeof r.json === 'object', `${label}: 响应体应为合法 JSON，实际: ${r.text.slice(0, 260)}`);
  assert.equal(r.json.type, 'error', `${label}: error.type 顶层应为 error`);
  const msg = r.json.error?.message;
  assert.equal(typeof msg, 'string', `${label}: error.message 应为字符串`);
  if (errType) {
    assert.equal(r.json.error.type, errType, `${label}: error.type 应为 ${errType}，实际 ${r.json.error.type}`);
  }
  if (exact !== undefined) {
    assert.equal(msg, exact, `${label}: error.message 应恰为 ${JSON.stringify(exact)}，实际 ${JSON.stringify(msg)}`);
  }
  for (const s of includes) {
    assert.ok(msg.includes(s), `${label}: error.message 应包含 ${JSON.stringify(s)}，实际: ${msg.slice(0, 260)}`);
  }
  for (const s of excludes) {
    assert.ok(!msg.includes(s), `${label}: error.message 不应包含 ${JSON.stringify(s)}，实际: ${msg.slice(0, 260)}`);
  }
  return msg;
}

/** 断言已发响应头时的标准 SSE error 事件契约 */
export function assertSseErr(r, { errType, includes = [], excludes = [] } = {}, label) {
  const events = parseSse(r.text);
  const errEv = [...events].reverse().find((e) => e.event === 'error' || e.data?.type === 'error');
  assert.ok(errEv, `${label}: 响应中应包含 SSE error 事件，实际尾部: ${r.text.slice(-300)}`);
  assert.equal(errEv.data?.type, 'error', `${label}: SSE error 数据顶层 type 应为 error，实际 ${JSON.stringify(errEv.data).slice(0, 200)}`);
  const msg = errEv.data?.error?.message;
  assert.equal(typeof msg, 'string', `${label}: SSE error.message 应为字符串`);
  if (errType) {
    assert.equal(errEv.data.error.type, errType, `${label}: SSE error.type 应为 ${errType}，实际 ${errEv.data.error.type}`);
  }
  for (const s of includes) {
    assert.ok(msg.includes(s), `${label}: SSE error.message 应包含 ${JSON.stringify(s)}，实际: ${msg.slice(0, 260)}`);
  }
  for (const s of excludes) {
    assert.ok(!msg.includes(s), `${label}: SSE error.message 不应包含 ${JSON.stringify(s)}，实际: ${msg.slice(0, 260)}`);
  }
  return { events, errEv, msg };
}

/** 检查文本不含 secret 的任何连续 n 字片段 */
export function assertNoSecretWindows(text, secret, label, n = 8) {
  const w = Math.min(n, secret.length);
  for (let i = 0; i + w <= secret.length; i++) {
    const piece = secret.slice(i, i + w);
    assert.ok(!text.includes(piece), `${label}: 返回内容泄露凭证片段 ${JSON.stringify(piece)} (第 ${i} 位起 ${w} 字)`);
  }
}

/**
 * 归一化还原文本（去除 ANSI/C1、HTML 标签、零宽字符、空白、字面转义与常见百分号编码），
 * 用于验证错误输出即使经剥离/拼接也无法拼读出凭证。
 */
export function normalizeForLeakAudit(text) {
  let s = String(text);
  // 还原 JSON \uXXXX 与 \/
  s = s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  s = s.replace(/\\\//g, '/').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  s = s.replace(/\\[nrtbf]/g, '');
  // 常见单字节 URL 百分号编码还原（容错非法序列）
  s = s.replace(/%([0-9a-fA-F]{2})/g, (m, h) => {
    const code = parseInt(h, 16);
    return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : m;
  });
  // 剥离 ANSI / C1 转义序列
  s = s.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');
  s = s.replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '');
  s = s.replace(/[\u001b\u009b\u009d]/g, '');
  // 剥离 HTML 标签、零宽字符与空白
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\s]/g, '');
  return s;
}

/** 断言响应文本及其归一化形态均无法拼读出凭证 */
export function assertNoReadableSecret(text, secret, label, n = 8) {
  assertNoSecretWindows(text, secret, `${label}(原文)`, n);
  const compactSecret = secret.replace(/\s+/g, '');
  const norm = normalizeForLeakAudit(text);
  assertNoSecretWindows(norm, compactSecret, `${label}(归一化拼读)`, n);
}

/** 断言文本不含残留 ANSI / C1 终端控制序列 */
export function assertNoAnsiEscape(text, label) {
  const ansiRe = /(?:\u001b\[|\u001b\]|\u009b|\u009d|\u001b[PX^_])/;
  assert.ok(!ansiRe.test(text), `${label}: 不应残留 ANSI/C1 终端控制序列，实际片段: ${JSON.stringify(text.slice(0, 260))}`);
}

/** 断言文本不含孤立半个 UTF-16 代理对 */
export function assertNoLoneSurrogate(text, label) {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `${label}: 位置 ${i} 出现孤立高代理码元 0x${c.toString(16)}`);
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      assert.fail(`${label}: 位置 ${i} 出现孤立低代理码元 0x${c.toString(16)}`);
    }
  }
}

/** 收集 HTTP 响应中所有可观测文本（原文 + 解析后 JSON 字段 + 解析后 SSE 数据） */
export function collectResponseTexts(r) {
  const parts = [r.text];
  if (r.json) parts.push(JSON.stringify(r.json));
  for (const ev of parseSse(r.text)) {
    if (typeof ev.data === 'string') parts.push(ev.data);
    else parts.push(JSON.stringify(ev.data));
  }
  return parts.join('\n');
}
