// r14-1:GitHub 访问的代理回落层(原在 routes/skills.js,抽出共用)。
// 背景:Node 的 fetch(undici)**不读系统代理**,墙内机器直连 api.github.com 常年失败;
// 版本检测原来用裸 fetch → 其他电脑(Mac/Win)一律"检测不到更新",而本机因 Clash TUN
// 劫持全部流量才恰好能通,长期掩盖了这个问题。
// 策略:先直连;网络层失败或 GitHub 匿名限流 403 → 走本机代理(CONNECT 隧道)重试。
// 不设全局代理、不碰 claude 子进程环境。
import { request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { resolveGithubToken, invalidateGithubToken, withGithubAuth } from './github-token.js';

let _localProxyDetector = null;
export function setLocalProxyDetector(fn) {
  _localProxyDetector = typeof fn === 'function' ? fn : null;
}
async function resolveLocalProxyDetector() {
  if (_localProxyDetector) return _localProxyDetector;
  const mod = await import('../routes/version-check.js');
  _localProxyDetector = typeof mod.detectLocalProxy === 'function' ? mod.detectLocalProxy : null;
  return _localProxyDetector;
}

const DEFAULT_PROXY_MAX_BYTES = 10 * 1024 * 1024;
const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie']);

function stripCrossOriginHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    if (SENSITIVE_REDIRECT_HEADERS.has(String(k).toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

// 这里手写标准 CONNECT 隧道(等价 curl -x),仅 skills 的 GitHub/Gitee 请求用,
// 不设任何全局代理、不碰 claude 子进程环境。仅网络层失败才回落;HTTP 4xx/5xx 正常返回。
export function proxyGet(url, proxyUrl, {
  headers = {},
  timeoutMs = 20000,
  redirects = 2,
  signal = null,
  maxBytes = DEFAULT_PROXY_MAX_BYTES,
  ca = undefined,
} = {}) {
  const cap = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : DEFAULT_PROXY_MAX_BYTES;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('请求已中止');
      err.name = 'AbortError';
      return reject(err);
    }
    let u, p;
    try {
      u = new URL(url);
      p = new URL(proxyUrl);
    } catch {
      return reject(new Error('非法代理或目标 URL'));
    }
    if (u.protocol !== 'https:') {
      return reject(new Error('代理隧道仅允许 HTTPS 目标地址'));
    }

    let settled = false;
    let redirecting = false;
    let activeReq = null;
    let activeSocket = null;
    const creq = httpRequest({ host: p.hostname, port: Number(p.port) || 80, method: 'CONNECT', path: `${u.hostname}:${u.port || 443}` });

    const cleanupSignal = () => {
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
    };
    const destroyAll = (err) => {
      try { activeReq?.destroy(err); } catch {}
      try { activeSocket?.destroy(); } catch {}
      try { creq.destroy(); } catch {}
      activeReq = null;
      activeSocket = null;
    };
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      if (err) {
        destroyAll(err);
        reject(err);
      } else {
        try { activeSocket?.destroy(); } catch {}
        activeSocket = null;
        resolve(val);
      }
    };
    const onAbort = () => {
      const err = new Error('代理请求已中止');
      err.name = 'AbortError';
      done(err);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    creq.setTimeout(timeoutMs, () => creq.destroy(new Error('代理连接超时')));
    creq.on('error', (err) => done(err));
    creq.on('close', () => {
      if (!settled && !activeSocket) {
        done(new Error('代理 CONNECT 隧道提前关闭'));
      }
    });
    creq.on('connect', (cres, socket) => {
      creq.setTimeout(0);
      if (settled) { socket.destroy(); return; }
      activeSocket = socket;
      if (cres.statusCode !== 200) { socket.destroy(); activeSocket = null; return done(new Error(`代理 CONNECT ${cres.statusCode}`)); }
      const req = httpsRequest(url, { createConnection: () => socket, agent: false, headers, ...(ca ? { ca } : {}) }, (r) => {
        if ([301, 302, 307, 308].includes(r.statusCode) && r.headers.location && redirects > 0) {
          let nextUrl;
          try {
            nextUrl = new URL(r.headers.location, url);
          } catch {
            r.resume();
            r.destroy();
            return done(new Error('代理收到非法重定向目标'));
          }
          if (nextUrl.protocol !== 'https:') {
            r.resume();
            r.destroy();
            return done(new Error('代理拒绝降级到非 HTTPS 重定向地址'));
          }
          const nextHeaders = nextUrl.origin === u.origin ? headers : stripCrossOriginHeaders(headers);
          redirecting = true;
          r.resume();
          r.destroy();
          req.destroy();
          try { socket.destroy(); } catch {}
          activeReq = null;
          activeSocket = null;
          cleanupSignal();
          return proxyGet(nextUrl.href, proxyUrl, {
            headers: nextHeaders,
            timeoutMs,
            redirects: redirects - 1,
            signal,
            maxBytes: cap,
            ...(ca ? { ca } : {}),
          }).then((v) => done(null, v), (e) => done(e));
        }
        const cl = Number(r.headers['content-length']);
        if (Number.isFinite(cl) && cl > cap) {
          r.resume();
          r.destroy();
          return done(new Error(`代理响应体超出 ${cap} 字节上限`));
        }
        const chunks = [];
        let total = 0;
        let ended = false;
        r.on('data', (c) => {
          if (settled) return;
          total += c.length;
          if (total > cap) {
            chunks.length = 0;
            r.resume();
            r.destroy();
            done(new Error(`代理响应体超出 ${cap} 字节上限`));
            return;
          }
          chunks.push(c);
        });
        r.on('error', (err) => done(err));
        r.on('end', () => {
          ended = true;
          if (settled) return;
          const buf = Buffer.concat(chunks, total);
          done(null, {
            ok: r.statusCode >= 200 && r.statusCode < 300,
            status: r.statusCode,
            headers: { get: (k) => r.headers[String(k).toLowerCase()] ?? null },
            text: async () => buf.toString('utf-8'),
            json: async () => JSON.parse(buf.toString('utf-8')),
            arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
          });
        });
        r.on('close', () => {
          if (!settled && !ended && !redirecting) {
            done(new Error('代理响应连接提前关闭'));
          }
        });
      });
      activeReq = req;
      req.setTimeout(timeoutMs, () => req.destroy(new Error('代理请求超时')));
      req.on('error', (err) => {
        if (!redirecting) done(err);
      });
      req.end();
    });
    creq.end();
  });
}
export let _proxyHit = { at: 0, url: null }; // 探测结果 60s 缓存,避免每个文件下载都探测一轮端口
async function localProxy() {
  if (Date.now() - _proxyHit.at > 60_000) {
    const detector = await resolveLocalProxyDetector().catch(() => null);
    _proxyHit = { at: Date.now(), url: detector ? await detector().catch(() => null) : null };
  }
  return _proxyHit.url;
}
export async function gfetch(url, opts = {}, _noAuth = false) {
  // 限流修复:api.github.com 的请求自动带令牌(env → 界面填的 PAT → gh auth token,见 github-token.js)。
  // 匿名 60 次/小时按出口 IP 计,共享代理出口配额常年打满=技能市场恒空的根因;带令牌 5000 次/小时
  // 按令牌计。raw/gitee 不注入;代理回落链路同样带(CONNECT 隧道 TLS 端到端,代理看不到请求头)。
  let headers = opts.headers || {};
  let usedToken = false;
  if (!_noAuth && String(url).startsWith('https://api.github.com/')) {
    const authed = withGithubAuth(url, headers, (await resolveGithubToken())?.token);
    if (authed) { headers = authed; usedToken = true; }
  }
  const { maxBytes, ...fetchOpts } = opts;
  const proxyOpts = { headers, signal: opts.signal, ...(maxBytes !== undefined ? { maxBytes } : {}) };
  let r;
  let viaProxy = false;
  try { r = await fetch(url, { ...fetchOpts, headers }); }
  catch (e) {
    if (opts.signal?.aborted) throw e;
    const proxy = await localProxy();
    if (!proxy) throw e;
    try { r = await proxyGet(url, proxy, proxyOpts); viaProxy = true; }
    catch { throw e; } // 代理也失败 → 抛原始直连错误(对用户更可读)
  }
  // 带注入令牌收到 401 = 令牌失效(吊销/过期/gh 已轮换):作废缓存,退回匿名重试一次。
  // 最坏结果=回到没有令牌时的匿名行为,不会比改动前更差。
  if (r.status === 401 && usedToken) { invalidateGithubToken(); return gfetch(url, opts, true); }
  // GitHub 匿名 API 限流(60次/时)按来源 IP 计:直连配额烧光时换代理链路重试,配额独立。
  // 仅匿名请求值得换链路:带令牌后配额按令牌计,换出口 IP 无意义,白耗一次请求(判官 minor-2)。
  if (!usedToken && !viaProxy && r.status === 403 && url.startsWith('https://api.github.com/')) {
    const proxy = await localProxy();
    if (proxy) { try { const pr = await proxyGet(url, proxy, proxyOpts); if (pr.ok) return pr; } catch { /* 保留原响应 */ } }
  }
  return r;
}

