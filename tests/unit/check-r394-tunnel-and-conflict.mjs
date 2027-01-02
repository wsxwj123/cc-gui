import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  negotiateAcceptEncoding,
  createHttpCompressionMiddleware,
} from '../../server/utils/http-compression.js';
import { applyStaticAssetCacheHeaders } from '../../server/utils/static-cache-headers.js';
import { buildCloudflaredTunnelArgs } from '../../server/services/cloudflared-tunnel.js';
import {
  MOBILE_INITIAL_HISTORY_PAGE_SIZE,
  HISTORY_PAGE_SIZE,
  resolveSessionFetchLimit,
  historyFetchLimit,
} from '../../client/src/utils/historyPaging.js';
import {
  markGuiManagedSessionWrite,
  extractSessionIdFromJsonlPath,
  isGuiManagedSessionFileChange,
  clearGuiManagedSessionWritesForTest,
} from '../../server/utils/gui-session-writes.js';
import { shouldShowSessionConflictNotice } from '../../client/src/utils/sessionNotices.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

async function checkAsync(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

// 1. negotiateAcceptEncoding
check('negotiateAcceptEncoding prefers br, honors q-values, q=0, and wildcard', () => {
  assert.equal(negotiateAcceptEncoding('gzip, br'), 'br');
  assert.equal(negotiateAcceptEncoding('BR;q=0.5, GZIP;q=0.9'), 'gzip');
  assert.equal(negotiateAcceptEncoding('br;q=0, gzip;q=0'), null);
  assert.equal(negotiateAcceptEncoding('br;q=0, *'), 'gzip');
  assert.equal(negotiateAcceptEncoding('*'), 'br');
  assert.equal(negotiateAcceptEncoding(''), null);
  assert.equal(negotiateAcceptEncoding(undefined), null);
});

// 2. createHttpCompressionMiddleware end-to-end HTTP checks
function startTestServer(handler) {
  const mw = createHttpCompressionMiddleware({ thresholdBytes: 1024 });
  const server = http.createServer((req, res) => {
    mw(req, res, () => handler(req, res));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function rawRequest(port, reqPath, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

const largeJson = JSON.stringify({ items: Array.from({ length: 120 }, (_, i) => ({ id: i, text: 'hello tunnel acceleration payload' })) });

await checkAsync('http-compression streams chunked br/gzip and removes Content-Length + merges Vary', async () => {
  const { server, port } = await startTestServer((req, res) => {
    if (req.url === '/chunked') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Vary', 'Origin');
      res.write(largeJson.slice(0, 600));
      setTimeout(() => {
        res.write(largeJson.slice(600, 1500));
        res.end(largeJson.slice(1500));
      }, 10);
      return;
    }
    if (req.url === '/with-cl') {
      const buf = Buffer.from(largeJson, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(buf.length),
        Vary: 'Origin, Accept-Encoding',
      });
      res.end(buf);
      return;
    }
    if (req.url === '/small') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('data: first\n\n');
      setTimeout(() => res.end('data: second\n\n'), 150);
      return;
    }
    if (req.url === '/set-cookie-head') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'sid=abc; HttpOnly' });
      res.end(largeJson);
      return;
    }
    if (req.url === '/no-transform') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-transform' });
      res.end(largeJson);
      return;
    }
    if (req.url === '/206') {
      res.writeHead(206, { 'Content-Type': 'text/plain' });
      res.end('x'.repeat(2000));
      return;
    }
    if (req.url === '/304') {
      res.writeHead(304, {});
      res.end();
      return;
    }
    if (req.url === '/font') {
      res.writeHead(200, { 'Content-Type': 'font/woff2' });
      res.end(Buffer.alloc(2048, 0x41));
      return;
    }
    if (req.url.startsWith('/api/auth/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(largeJson);
      return;
    }
    if (req.url === '/disconnect') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write(largeJson);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(largeJson);
  });

  try {
    const rChunkBr = await rawRequest(port, '/chunked', { headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(rChunkBr.headers['content-encoding'], 'br');
    assert.equal(rChunkBr.headers['content-length'], undefined);
    assert.match(String(rChunkBr.headers.vary), /Origin/i);
    assert.match(String(rChunkBr.headers.vary), /Accept-Encoding/i);
    assert.equal(zlib.brotliDecompressSync(rChunkBr.body).toString('utf8'), largeJson);

    const rWithClGzip = await rawRequest(port, '/with-cl', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(rWithClGzip.headers['content-encoding'], 'gzip');
    assert.equal(rWithClGzip.headers['content-length'], undefined);
    const varyTokens = String(rWithClGzip.headers.vary).split(',').map((s) => s.trim().toLowerCase());
    assert.equal(varyTokens.filter((t) => t === 'accept-encoding').length, 1);
    assert.equal(zlib.gunzipSync(rWithClGzip.body).toString('utf8'), largeJson);

    const rSmall = await rawRequest(port, '/small', { headers: { 'Accept-Encoding': 'br' } });
    assert.equal(rSmall.headers['content-encoding'], undefined);
    assert.equal(rSmall.body.toString('utf8'), JSON.stringify({ ok: true }));

    // SSE first chunk arrives promptly without buffering
    const sseStart = Date.now();
    await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/sse', headers: { 'Accept-Encoding': 'br, gzip' } }, (res) => {
        assert.equal(res.headers['content-encoding'], undefined);
        res.once('data', (chunk) => {
          assert.match(chunk.toString('utf8'), /first/);
          assert.ok(Date.now() - sseStart < 100, 'SSE first chunk should arrive unbuffered');
          req.destroy();
          resolve();
        });
      });
      req.on('error', reject);
      req.end();
    });

    for (const bypassPath of [
      '/set-cookie-head',
      '/no-transform',
      '/206',
      '/304',
      '/font',
      '/api/auth/session',
      '//api/tunnel/status',
      '/api/%61uth/login',
      '/api/auth-status',
      '/api/remote-hosts',
      '/api/sessions/s1/provider',
      '/api/drafts/d1/provider',
      '/api/providers',
      '/api/web-preview',
      '/api/managed-browser',
    ]) {
      const res = await rawRequest(port, bypassPath, { headers: { 'Accept-Encoding': 'br, gzip' } });
      assert.equal(res.headers['content-encoding'], undefined, `should bypass ${bypassPath}`);
    }

    const rHead = await rawRequest(port, '/with-cl', { method: 'HEAD', headers: { 'Accept-Encoding': 'br' } });
    assert.equal(rHead.headers['content-encoding'], undefined);

    const rRange = await rawRequest(port, '/with-cl', { headers: { 'Accept-Encoding': 'br', Range: 'bytes=0-100' } });
    assert.equal(rRange.headers['content-encoding'], undefined);

    // Premature disconnect should not throw or hang server
    await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/disconnect', headers: { 'Accept-Encoding': 'br', Connection: 'close' } }, () => {});
      req.on('error', () => {});
      setTimeout(() => {
        req.destroy();
        setTimeout(resolve, 20);
      }, 25);
      req.end();
    });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

// 2b. r396 审核回归：背压下不重复叠加 drain 监听器；客户端中途断连后继续 write/end 零异常零泄漏
await checkAsync('http-compression cleans drain/close listeners on premature disconnect and guards post-close writes', async () => {
  const mw = createHttpCompressionMiddleware({ thresholdBytes: 128 });
  const createMockRes = ({ backpressure = false } = {}) => {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.destroyed = false;
    res.writableEnded = false;
    const headers = new Map();
    res.setHeader = (k, v) => headers.set(String(k).toLowerCase(), v);
    res.getHeader = (k) => headers.get(String(k).toLowerCase());
    res.removeHeader = (k) => headers.delete(String(k).toLowerCase());
    res.writeHead = (code, h) => {
      res.statusCode = code;
      if (h && typeof h === 'object') {
        for (const [k, v] of Object.entries(h)) headers.set(k.toLowerCase(), v);
      }
      return res;
    };
    res.write = () => !backpressure;
    res.end = () => { res.writableEnded = true; res.emit('finish'); return res; };
    res.destroy = () => { res.destroyed = true; res.emit('close'); return res; };
    return res;
  };

  // (a) 压缩中触发 socket 背压 → 仅挂 1 个 drain 监听；提前 close → drain/close 监听器全清且后续 write/end 不抛错
  const res1 = createMockRes({ backpressure: true });
  mw({ method: 'GET', url: '/assets/app.js', headers: { 'accept-encoding': 'gzip' } }, res1, () => {});
  res1.setHeader('Content-Type', 'application/javascript');
  // 写入足够多的高熵不可压缩数据，促使 gzip 产出多个压缩块触发背压
  const payload = Buffer.alloc(64 * 1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + (i >> 3)) & 0xff;
  res1.write(payload);
  res1.write(payload);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(res1.listenerCount('drain') <= 1, `socket 背压下 drain 监听器不得重复堆叠 (got ${res1.listenerCount('drain')})`);

  // 客户端中途断连
  res1.destroyed = true;
  res1.emit('close');
  assert.equal(res1.listenerCount('drain'), 0, '断连后必须摘除 res 上的 drain 监听器');
  assert.equal(res1.listenerCount('close'), 0, '断连后必须摘除 res 上的 close 监听器');

  // 断连后上游继续 write / end 不得抛出 ERR_STREAM_DESTROYED，且 write 回调仍正常触发
  let cbCalled = false;
  const writeOk = res1.write(Buffer.from('late chunk'), () => { cbCalled = true; });
  assert.equal(writeOk, false);
  res1.end(Buffer.from('late end'));
  await new Promise((r) => setImmediate(r));
  assert.equal(cbCalled, true, '断连后补写应安全触发 callback 防上游挂死');
  assert.equal(res1.listenerCount('finish'), 0, '断连后 res.end 不得残留永不触发的 finish 监听');

  // (b) pending 态（未达阈值）提前断连同样清理 close 监听且忽略后续 end
  const res2 = createMockRes({ backpressure: false });
  mw({ method: 'GET', url: '/assets/small.js', headers: { 'accept-encoding': 'br' } }, res2, () => {});
  res2.setHeader('Content-Type', 'application/javascript');
  res2.write('const a = 1;');
  assert.equal(res2.listenerCount('close'), 1);
  res2.destroyed = true;
  res2.emit('close');
  assert.equal(res2.listenerCount('close'), 0);
  res2.end('const b = 2;');
});

// 3. static-cache-headers.js
check('applyStaticAssetCacheHeaders handles rootDir relative first segment and pathless POSIX/Win32', () => {
  const mkRes = () => {
    const h = {};
    return { headers: h, setHeader: (k, v) => { h[k] = v; } };
  };
  const r1 = mkRes();
  applyStaticAssetCacheHeaders(r1, '/app/dist/assets/index-abc.js', { rootDir: '/app/dist' });
  assert.equal(r1.headers['Cache-Control'], 'public, max-age=31536000, immutable');

  const r2 = mkRes();
  applyStaticAssetCacheHeaders(r2, '/app/dist/fonts/inter.woff2', { rootDir: '/app/dist' });
  assert.equal(r2.headers['Cache-Control'], 'public, max-age=31536000, immutable');

  const r3 = mkRes();
  applyStaticAssetCacheHeaders(r3, '/app/dist/icons/app.png', { rootDir: '/app/dist' });
  assert.equal(r3.headers['Cache-Control'], 'public, max-age=86400');

  const r4 = mkRes();
  applyStaticAssetCacheHeaders(r4, '/app/dist/index.html', { rootDir: '/app/dist' });
  assert.equal(r4.headers['Cache-Control'], 'no-cache, no-store, must-revalidate');
  assert.equal(r4.headers.Pragma, 'no-cache');
  assert.equal(r4.headers.Expires, '0');

  const r5 = mkRes();
  applyStaticAssetCacheHeaders(r5, '/app/dist/misc/assets/not-top-level.js', { rootDir: '/app/dist' });
  assert.equal(r5.headers['Cache-Control'], undefined);

  const r6 = mkRes();
  applyStaticAssetCacheHeaders(r6, 'C:\\cc-gui\\client\\dist\\fonts\\a.woff2');
  assert.equal(r6.headers['Cache-Control'], 'public, max-age=31536000, immutable');

  const r7 = mkRes();
  applyStaticAssetCacheHeaders(r7, 'C:\\cc-gui\\client\\dist\\icons\\icon.svg');
  assert.equal(r7.headers['Cache-Control'], 'public, max-age=86400');
});

// 4. buildCloudflaredTunnelArgs
check('buildCloudflaredTunnelArgs forces --protocol http2 and excludes tokens', () => {
  const quick = buildCloudflaredTunnelArgs({
    mode: 'quick',
    localOriginUrl: 'http://127.0.0.1:3000',
    token: 'SECRET_SHOULD_NOT_LEAK',
  });
  assert.deepEqual(quick, ['tunnel', '--protocol', 'http2', '--no-autoupdate', '--url', 'http://127.0.0.1:3000']);
  assert.ok(!quick.some((x) => String(x).includes('SECRET_SHOULD_NOT_LEAK')));

  const named = buildCloudflaredTunnelArgs({
    mode: 'named',
    localOriginUrl: 'http://127.0.0.1:3000',
    token: 'ANOTHER_SECRET',
  });
  assert.deepEqual(named, ['tunnel', '--protocol', 'http2', '--no-autoupdate', 'run']);
  assert.ok(!named.some((x) => String(x).includes('ANOTHER_SECRET')));
});

// 5. resolveSessionFetchLimit
check('resolveSessionFetchLimit supports compactInitial=40 and delegates historyFetchLimit', () => {
  assert.equal(HISTORY_PAGE_SIZE, 120);
  assert.equal(MOBILE_INITIAL_HISTORY_PAGE_SIZE, 40);
  assert.equal(resolveSessionFetchLimit(0, { compactInitial: true }), 40);
  assert.equal(resolveSessionFetchLimit(10, { compactInitial: true }), 40);
  assert.equal(resolveSessionFetchLimit(80, { compactInitial: true }), 80);
  assert.equal(resolveSessionFetchLimit(5000, { compactInitial: true }), 2000);
  for (const n of [0, 10, 40, 120, 350, 2000, 9999]) {
    assert.equal(resolveSessionFetchLimit(n, { compactInitial: false }), historyFetchLimit(n));
  }
});

// 6. gui-session-writes.js including 512 LRU cap
check('gui-session-writes extracts cross-platform sids and enforces 512 LRU cap', () => {
  clearGuiManagedSessionWritesForTest();
  assert.equal(extractSessionIdFromJsonlPath('/home/u/.claude/projects/abc/sid-1.jsonl'), 'sid-1');
  assert.equal(extractSessionIdFromJsonlPath('C:\\Users\\u\\.claude\\projects\\abc\\sid-2.jsonl'), 'sid-2');
  assert.equal(extractSessionIdFromJsonlPath('/home/u/.claude/projects/abc/parent-9/subagents/agent-1.jsonl'), 'parent-9');
  assert.equal(extractSessionIdFromJsonlPath('/home/u/.claude/settings.json'), null);

  const base = 1_000_000;
  markGuiManagedSessionWrite('sid-1', base);
  assert.equal(isGuiManagedSessionFileChange('/home/u/.claude/projects/abc/sid-1.jsonl', { now: base + 5000 }), true);
  assert.equal(isGuiManagedSessionFileChange('/home/u/.claude/projects/abc/sid-1.jsonl', { now: base + 12_001 }), false);
  assert.equal(isGuiManagedSessionFileChange('/home/u/.claude/projects/abc/sid-unknown.jsonl', {
    now: base + 5000,
    isTurnRunning: (sid) => sid === 'sid-unknown',
  }), true);

  clearGuiManagedSessionWritesForTest();
  for (let i = 0; i < 512; i += 1) {
    markGuiManagedSessionWrite(`lru-${i}`, base + i);
  }
  // Access/update lru-0 to make it newest, then insert lru-512 -> lru-1 evicted, lru-0 kept
  markGuiManagedSessionWrite('lru-0', base + 600);
  markGuiManagedSessionWrite('lru-512', base + 601);
  assert.equal(isGuiManagedSessionFileChange('/p/projects/h/lru-0.jsonl', { now: base + 602, graceMs: 12_000 }), true);
  assert.equal(isGuiManagedSessionFileChange('/p/projects/h/lru-1.jsonl', { now: base + 602, graceMs: 12_000 }), false);
  assert.equal(isGuiManagedSessionFileChange('/p/projects/h/lru-512.jsonl', { now: base + 602, graceMs: 12_000 }), true);
  clearGuiManagedSessionWritesForTest();
});

// 7. shouldShowSessionConflictNotice
check('shouldShowSessionConflictNotice handles read-only multi-device and dismiss combinations', () => {
  assert.deepEqual(shouldShowSessionConflictNotice({ hasSession: false, peerCount: 3, externalWriteDetected: true }), { show: false, reason: null });
  assert.deepEqual(shouldShowSessionConflictNotice({ hasSession: true, isDraft: true, peerCount: 3, externalWriteDetected: true }), { show: false, reason: null });
  assert.deepEqual(shouldShowSessionConflictNotice({ hasSession: true, peerCount: 2 }), { show: false, reason: null });
  assert.deepEqual(shouldShowSessionConflictNotice({ hasSession: true, peerCount: 2, hasLocalComposerDraft: true }), { show: true, reason: 'peer_composing' });
  assert.deepEqual(shouldShowSessionConflictNotice({ hasSession: true, peerCount: 2, hasQueuedMessages: true }), { show: true, reason: 'peer_composing' });
  assert.deepEqual(shouldShowSessionConflictNotice({ hasSession: true, peerCount: 2, peerConflictDismissed: true, hasLocalComposerDraft: true }), { show: false, reason: null });
  assert.deepEqual(shouldShowSessionConflictNotice({ hasSession: true, peerCount: 2, peerConflictDismissed: true, externalWriteDetected: true }), { show: true, reason: 'peer_and_external_write' });
  assert.deepEqual(shouldShowSessionConflictNotice({ hasSession: true, peerCount: 1, peerConflictDismissed: true, externalWriteDetected: true }), { show: true, reason: 'external_write' });
});

// 8. Source wiring static guards
check('source wiring guards confirm all B5, tunnel accel, and conflict fixes are wired', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  assert.match(read('server/routes/skins-packs.js'), /let measuring = false/);
  assert.match(read('server/routes/skins-packs.js'), /meter\.unref\?\.\(\)/);
  assert.match(read('server/services/skill-staging.js'), /let measuring = false/);
  assert.match(read('server/routes/chat.js'), /keepAlive\.unref\?\.\(\)/);
  // r394 审查修正：_waitChildExit 的 timer/poll 是 await Promise 的唯一解决来源，须保持 ref（unref 会触发 exit 13）
  const cuRuntimeSrc = read('server/computer-use/cu-runtime.js');
  assert.match(cuRuntimeSrc, /_waitChildExit\(/);
  assert.doesNotMatch(cuRuntimeSrc, /timer\.unref\?\.\(\)/);
  assert.doesNotMatch(cuRuntimeSrc, /poll\.unref\?\.\(\)/);

  const serverIndex = read('server/index.js');
  assert.match(serverIndex, /createHttpCompressionMiddleware\(\{[\s\S]*?isSessionProviderEndpoint\(req\)/);
  assert.match(serverIndex, /applyStaticAssetCacheHeaders\(res, filePath, \{ rootDir: clientDist \}\)/);
  assert.match(serverIndex, /isGuiManagedSessionFileChange\(normPath, \{ isTurnRunning: isSessionTurnRunning \}\)/);

  assert.match(read('server/broadcast.js'), /guiManaged: true/);
  assert.match(read('server/routes/chat.js'), /markGuiManagedSessionWrite/);
  assert.match(read('client/src/hooks/useWebSocket.js'), /internal: data\.guiManaged === true/);
  assert.match(read('client/src/components/ChatInput.jsx'), /onComposerDirtyChange = null/);
  assert.match(read('client/src/components/ChatInput.jsx'), /lastComposerDirtyRef/);

  const appJsx = read('client/src/App.jsx');
  assert.match(appJsx, /shouldShowSessionConflictNotice/);
  assert.match(appJsx, /onComposerDirtyChange=\{handleComposerDirtyChange\}/);
  assert.match(appJsx, /data-testid="session-conflict-notice"/);
  assert.match(appJsx, /if \(!appRemoteAuth\?\.resolved \|\| appRemoteAuth\?\.isLocal !== true\) return;/);
});

console.log(`ALL PASSED (${passed} checks)`);
