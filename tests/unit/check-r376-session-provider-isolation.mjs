#!/usr/bin/env node
// r376-session-provider-isolation 全面白盒单测（覆盖封板设计方案 §7.2 全部 10 项必测维度）。
// 严格隔离临时目录与 127.0.0.1:0 随机端口，绝不触碰宿主 ~/.claude-gui/、~/.claude/settings.json 与受保护端口。
// Run: node tests/unit/check-r376-session-provider-isolation.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// 在导入依赖 homedir 的模块前不污染全局真实 HOME，通过独立临时 HOME 隔离所有落盘测试
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r376-unit-'));
const ORIG_HOME = process.env.HOME;
const ORIG_USERPROFILE = process.env.USERPROFILE;
const ORIG_CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
delete process.env.CLAUDE_CONFIG_DIR;

const registry = await import('../../server/services/proxy-route-registry.js');
const sessionProviders = await import('../../server/services/session-providers.js');
const contextTokens = await import('../../server/utils/context-tokens.js');
const anthropicProxy = await import('../../server/services/anthropic-proxy.js');
const openaiProxy = await import('../../server/services/openai-proxy.js');
const geminiProxy = await import('../../server/services/gemini-proxy.js');
const localOnlyGate = await import('../../server/services/local-only-gate.js');

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack || err?.message || err).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

function startLocalHttpServer(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        server: srv,
        port,
        baseURL: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => {
          try { srv.closeAllConnections?.(); } catch {}
          srv.close(() => r());
        }),
      });
    });
  });
}

function rawHttpRequest({ port, method = 'POST', rawPath, rawHeaders = [], body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: rawPath,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    for (const [k, v] of rawHeaders) {
      req.setHeader(k, v);
    }
    if (body) req.write(body);
    req.end();
  });
}

console.log('r376-session-provider-isolation 白盒单测（§7.2 全部 10 项维度）');

try {
  // ── 维度 1：零全局污染 & 29 键单源受控覆写层 ──────────────────────────────────
  await check('1. SESSION_PROVIDER_ENV_KEYS 包含全部 29 个受控键，构建前全置空串且零污染 settings.json', async () => {
    const keys = sessionProviders.SESSION_PROVIDER_ENV_KEYS;
    assert.equal(keys.length, 29, `受控键数量应为 29，实际 ${keys.length}`);
    for (const must of [
      'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL',
      'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_ATTRIBUTION_HEADER',
      'CLAUDE_CODE_AUTO_MODE_SERVER', 'CLAUDE_CODE_AUTO_MODE_MODEL',
      'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
      'CLAUDE_CODE_CARVED_SLATE', 'ENABLE_TOOL_SEARCH',
    ]) {
      assert.ok(keys.includes(must), `缺少受控键 ${must}`);
    }

    const overlay = sessionProviders.buildSessionProviderEnvOverlay({
      runtimeCtx: { mode: 'session', isOfficial: false, model: 'm-1', descriptor: { tierModels: { sonnet: 'm-sonnet' } } },
      proxyBaseUrl: 'http://127.0.0.1:8789/p/12345678901234567890123456789012',
      reqSecret: 'r376_secret_val',
      model: 'm-1',
      promptCacheOn: true,
    });
    for (const k of keys) {
      assert.equal(typeof overlay[k], 'string', `键 ${k} 必须是字符串`);
    }
    assert.equal(overlay.ANTHROPIC_API_KEY, '', '第三方隔离必须清空 ANTHROPIC_API_KEY');
    assert.equal(overlay.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8789/p/12345678901234567890123456789012');
    assert.equal(overlay.ANTHROPIC_AUTH_TOKEN, 'r376_secret_val');
    assert.equal(overlay.ANTHROPIC_DEFAULT_SONNET_MODEL, 'm-sonnet');
    assert.equal(overlay.CLAUDE_CODE_CARVED_SLATE, '1');
    assert.equal(overlay.ENABLE_TOOL_SEARCH, 'false');

    // 验证绑定与读取不触碰 ~/.claude/settings.json
    const claudeDir = path.join(TEST_HOME, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, 'settings.json');
    const original = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://global.example.com' } }, null, 2);
    fs.writeFileSync(settingsPath, original, 'utf8');
    await sessionProviders.getSessionProviderBinding('sid-dim1-check');
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), original, '读取绑定不得修改 settings.json');
  });

  // ── 维度 2：双上游并发分流 + rebuildsProcess 语义 ──────────────────────────────
  await check('2. 双上游不可变快照隔离并发转发，零读模块级全局 upstream', async () => {
    registry.resetProxyRouteRegistryForTest();
    const hitsA = [];
    const hitsB = [];
    const hitsGlobal = [];
    const upA = await startLocalHttpServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        hitsA.push({ url: req.url, auth: req.headers.authorization, apiKey: req.headers['x-api-key'], body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_a', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'FROM_A' }] }));
      });
    });
    const upB = await startLocalHttpServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        hitsB.push({ url: req.url, auth: req.headers.authorization, apiKey: req.headers['x-api-key'], body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_b', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'FROM_B' }] }));
      });
    });
    const upG = await startLocalHttpServer((req, res) => {
      hitsGlobal.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_g', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'FROM_G' }] }));
    });
    try {
      const proxyPort = await anthropicProxy.startAnthropicProxy(0);
      assert.ok(proxyPort > 0);
      anthropicProxy.setAnthropicUpstream({ baseURL: upG.baseURL, authToken: 'sk-global-trap-0000' });

      const regA = registry.registerIsolatedRoute({
        protocol: 'anthropic',
        boundPort: proxyPort,
        providerId: 'prov-a',
        providerFp: 'fp-a',
        upstream: { baseURL: upA.baseURL, authToken: 'sk-real-upstream-A-1111', models: ['m-a'], defaultModel: 'm-a' },
      });
      const regB = registry.registerIsolatedRoute({
        protocol: 'anthropic',
        boundPort: proxyPort,
        providerId: 'prov-b',
        providerFp: 'fp-b',
        upstream: { baseURL: upB.baseURL, authToken: 'sk-real-upstream-B-2222', models: ['m-b'], defaultModel: 'm-b' },
      });
      assert.equal(regA.ok, true);
      assert.equal(regB.ok, true);

      const [rA, rB] = await Promise.all([
        rawHttpRequest({
          port: proxyPort,
          rawPath: `/p/${regA.capToken}/v1/messages?beta=true`,
          rawHeaders: [['authorization', `Bearer ${regA.reqSecret}`], ['content-type', 'application/json']],
          body: JSON.stringify({ model: 'm-a', max_tokens: 16, messages: [{ role: 'user', content: 'hello A' }] }),
        }),
        rawHttpRequest({
          port: proxyPort,
          rawPath: `/p/${regB.capToken}/v1/messages?beta=true`,
          rawHeaders: [['authorization', `Bearer ${regB.reqSecret}`], ['content-type', 'application/json']],
          body: JSON.stringify({ model: 'm-b', max_tokens: 16, messages: [{ role: 'user', content: 'hello B' }] }),
        }),
      ]);

      assert.equal(rA.status, 200);
      assert.equal(rB.status, 200);
      assert.equal(hitsGlobal.length, 0, '分支 A 严禁访问全局 upstream');
      assert.equal(hitsA.length, 1);
      assert.equal(hitsB.length, 1);
      // 验证客户端 reqSecret 已被剥离，上游仅收到各自真实 Key
      assert.equal(hitsA[0].auth, 'Bearer sk-real-upstream-A-1111');
      assert.equal(hitsA[0].apiKey, 'sk-real-upstream-A-1111');
      assert.equal(hitsA[0].url, '/v1/messages?beta=true', '上游路径不得包含 /p/<capToken>');
      assert.equal(hitsB[0].auth, 'Bearer sk-real-upstream-B-2222');
      assert.equal(hitsB[0].url, '/v1/messages?beta=true');
    } finally {
      anthropicProxy.setAnthropicUpstream(null);
      await anthropicProxy.stopAnthropicProxy();
      await Promise.all([upA.close(), upB.close(), upG.close()]);
    }
  });

  // ── 维度 3：SSRF 全 IP 变形 / DNS Rebinding / lookup 4 签名 / 全 3xx 拦截 ───────
  await check('3. SSRF 全 IP 字面量变形、端口黑名单、localhost 二次校验、lookup 4 种签名与全 3xx 拦截', async () => {
    const blockedUrls = [
      'http://198.18.0.1:8080',
      'http://0.0.0.0:8080',
      'http://[::]:8080',
      'http://[::127.0.0.1]:8080',
      'http://127.0.0.2:9999',
      'http://[::ffff:7f00:1]:9999',
      'http://[fe81::1]:9999',
      'http://169.254.169.254/latest/meta-data',
      'http://0177.0.0.1:9999',
      'http://2130706433:9999',
      'https://user:pass@api.example.com',
      'https://api.example.com/v1?key=1',
      'https://api.example.com/v1#frag',
      'http://127.0.0.1:8788',
      'http://127.0.0.1:8789',
      'http://127.0.0.1:8790',
      'http://localhost:8789',
      'http://[::1]:8789',
    ];
    for (const u of blockedUrls) {
      const r = registry.validateAndNormalizeUpstreamURL(u, { blockedPorts: [6810] });
      assert.equal(r.ok, false, `必须拒绝危险地址: ${u}`);
    }
    assert.equal(registry.validateAndNormalizeUpstreamURL('http://127.0.0.1:6810', { blockedPorts: [6810] }).ok, false, '主服务端口黑名单必须拒绝');
    assert.equal(registry.validateAndNormalizeUpstreamURL('http://127.0.0.1:19999', { blockedPorts: [6810] }).ok, true, '合法本机端口放行');

    // lookup 4 种调用签名 + localhost 解析出非回环 IP 拒绝 + DNS Rebinding 拒绝 + 空数组错误
    const mockDnsPublic = (_h, _o, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]);
    const lkPublic = registry.createSafeLookup({ isExplicitLoopback: false, allowClashFakeIp: false, dnsLookupImpl: mockDnsPublic });
    await new Promise((resolve, reject) => lkPublic('example.com', (err, addr, fam) => {
      if (err) return reject(err);
      assert.equal(addr, '93.184.216.34'); assert.equal(fam, 4); resolve();
    }));
    await new Promise((resolve, reject) => lkPublic('example.com', 4, (err, addr, fam) => {
      if (err) return reject(err);
      assert.equal(addr, '93.184.216.34'); assert.equal(fam, 4); resolve();
    }));
    await new Promise((resolve, reject) => lkPublic('example.com', null, (err, addr, fam) => {
      if (err) return reject(err);
      assert.equal(addr, '93.184.216.34'); assert.equal(fam, 4); resolve();
    }));
    await new Promise((resolve, reject) => lkPublic('example.com', { all: true }, (err, list) => {
      if (err) return reject(err);
      assert.equal(list.length, 1); assert.equal(list[0].address, '93.184.216.34'); resolve();
    }));

    // localhost 解析出非回环 IP 必须整组拒绝并带 ERR_SSRF_BLOCKED
    const lkBadLocalhost = registry.createSafeLookup({
      isExplicitLoopback: true,
      dnsLookupImpl: (_h, _o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }, { address: '10.0.0.5', family: 4 }]),
    });
    await assert.rejects(
      () => new Promise((res, rej) => lkBadLocalhost('localhost', { all: true }, (e, v) => (e ? rej(e) : res(v)))),
      (e) => e?.code === 'ERR_SSRF_BLOCKED',
    );

    // DNS Rebinding（非回环域名解析到回环或内网）与空数组
    const lkRebind = registry.createSafeLookup({
      isExplicitLoopback: false,
      allowClashFakeIp: false,
      dnsLookupImpl: (_h, _o, cb) => cb(null, [{ address: '198.18.0.2', family: 4 }]),
    });
    await assert.rejects(
      () => new Promise((res, rej) => lkRebind('rebind.test', (e, v) => (e ? rej(e) : res(v)))),
      (e) => e?.code === 'ERR_SSRF_BLOCKED',
    );
    const lkEmpty = registry.createSafeLookup({
      isExplicitLoopback: false,
      dnsLookupImpl: (_h, _o, cb) => cb(null, []),
    });
    await assert.rejects(
      () => new Promise((res, rej) => lkEmpty('empty.test', (e, v) => (e ? rej(e) : res(v)))),
      (e) => e?.code === 'ENOTFOUND',
    );

    // 全 3xx（301/302/303/307/308）拦截、响应体取消、零回显 Location
    let trapHits = 0;
    const trap = await startLocalHttpServer((_req, res) => {
      trapHits += 1;
      res.writeHead(200); res.end('TRAP_HIT');
    });
    let currentCode = 302;
    const redirSrv = await startLocalHttpServer((_req, res) => {
      res.writeHead(currentCode, { Location: `${trap.baseURL}/secret-target-path` });
      res.end('redirect body');
    });
    try {
      for (const code of [301, 302, 303, 307, 308]) {
        currentCode = code;
        const out = await registry.safeUpstreamFetch(`${redirSrv.baseURL}/v1/messages`, { method: 'POST', body: '{}' });
        assert.equal(out.redirectBlocked, true, `HTTP ${code} 必须被拦截`);
        assert.equal(out.status, code);
        assert.equal(out.response, null);
      }
      assert.equal(trapHits, 0, '任何 3xx 都不允许发第二跳');
    } finally {
      await Promise.all([trap.close(), redirSrv.close()]);
    }
  });

  // ── 维度 4：隔离转发层畸形路径 / 双 Host / 空 x-api-key / 非白名单 / /v1/v1 防重 ──
  await check('4. 隔离转发层前置校验全矩阵（403/404 零 500）与 /v1/v1 去重', async () => {
    registry.resetProxyRouteRegistryForTest();
    const reg = registry.registerIsolatedRoute({
      protocol: 'anthropic',
      boundPort: 8789,
      providerId: 'p-check',
      providerFp: 'fp-check',
      upstream: { baseURL: 'http://127.0.0.1:19991/v1', authToken: 'sk-check-123456' },
    });
    assert.equal(reg.ok, true);
    assert.equal(registry.buildSafeUpstreamUrl('http://127.0.0.1:19991/v1', '/v1/messages', '?beta=true'), 'http://127.0.0.1:19991/v1/messages?beta=true');

    const bad403Cases = [
      { name: '缺 Host', req: { method: 'POST', url: `/p/${reg.capToken}/v1/messages`, rawHeaders: ['Authorization', `Bearer ${reg.reqSecret}`] } },
      { name: '双 Host', req: { method: 'POST', url: `/p/${reg.capToken}/v1/messages`, rawHeaders: ['Host', '127.0.0.1:8789', 'Host', '127.0.0.1:8789', 'Authorization', `Bearer ${reg.reqSecret}`] } },
      { name: 'localhost. 尾点', req: { method: 'POST', url: `/p/${reg.capToken}/v1/messages`, rawHeaders: ['Host', 'localhost.:8789', 'Authorization', `Bearer ${reg.reqSecret}`] } },
      { name: '大写 /P/', req: { method: 'POST', url: `/P/${reg.capToken}/v1/messages`, rawHeaders: ['Host', '127.0.0.1:8789', 'Authorization', `Bearer ${reg.reqSecret}`] } },
      { name: '裸 /p', req: { method: 'POST', url: '/p', rawHeaders: ['Host', '127.0.0.1:8789', 'Authorization', `Bearer ${reg.reqSecret}`] } },
      { name: '原始反斜杠', req: { method: 'POST', url: `/p/${reg.capToken}\\v1/messages`, rawHeaders: ['Host', '127.0.0.1:8789', 'Authorization', `Bearer ${reg.reqSecret}`] } },
      { name: '编码斜杠 %2F', req: { method: 'POST', url: `/p/${reg.capToken}/v1%2Fmessages`, rawHeaders: ['Host', '127.0.0.1:8789', 'Authorization', `Bearer ${reg.reqSecret}`] } },
      { name: '含 .. 段', req: { method: 'POST', url: `/p/${reg.capToken}/../v1/messages`, rawHeaders: ['Host', '127.0.0.1:8789', 'Authorization', `Bearer ${reg.reqSecret}`] } },
      { name: '超长 URL > 2048', req: { method: 'POST', url: `/p/${reg.capToken}/v1/messages?x=${'a'.repeat(2100)}`, rawHeaders: ['Host', '127.0.0.1:8789', 'Authorization', `Bearer ${reg.reqSecret}`] } },
      { name: '空 x-api-key（Spike 3 严拒）', req: { method: 'POST', url: `/p/${reg.capToken}/v1/messages`, rawHeaders: ['Host', '127.0.0.1:8789', 'Authorization', `Bearer ${reg.reqSecret}`, 'x-api-key', ''] } },
      { name: '双 Authorization 头', req: { method: 'POST', url: `/p/${reg.capToken}/v1/messages`, rawHeaders: ['Host', '127.0.0.1:8789', 'Authorization', `Bearer ${reg.reqSecret}`, 'Authorization', `Bearer ${reg.reqSecret}`] } },
      { name: '两头不等', req: { method: 'POST', url: `/p/${reg.capToken}/v1/messages`, rawHeaders: ['Host', '127.0.0.1:8789', 'Authorization', `Bearer ${reg.reqSecret}`, 'x-api-key', 'wrong-secret'] } },
      { name: '端口不符', req: { method: 'POST', url: `/p/${reg.capToken}/v1/messages`, rawHeaders: ['Host', '127.0.0.1:8788', 'Authorization', `Bearer ${reg.reqSecret}`] }, boundPort: 8788 },
    ];
    for (const c of bad403Cases) {
      const v = registry.inspectProxyRequest(c.req, { protocol: 'anthropic', boundPort: c.boundPort || 8789 });
      assert.equal(v.action, 'reject', `${c.name} 应被拒绝`);
      assert.equal(v.status, 403, `${c.name} 应返 403，实际 ${v.status}`);
    }

    // 合法凭据访问非白名单路径 → 404
    const v404 = registry.inspectProxyRequest({
      method: 'GET',
      url: `/p/${reg.capToken}/api/hello`,
      rawHeaders: ['Host', '127.0.0.1:8789', 'Authorization', `Bearer ${reg.reqSecret}`],
    }, { protocol: 'anthropic', boundPort: 8789 });
    assert.equal(v404.action, 'reject');
    assert.equal(v404.status, 404);

    // 合法白名单请求 → isolated
    const vOk = registry.inspectProxyRequest({
      method: 'POST',
      url: `/p/${reg.capToken}/v1/messages/count_tokens?beta=true`,
      rawHeaders: ['Host', 'LOCALHOST:8789', 'Authorization', `Bearer ${reg.reqSecret}`],
    }, { protocol: 'anthropic', boundPort: 8789 });
    assert.equal(vOk.action, 'isolated');
    assert.equal(vOk.strippedUrl, '/v1/messages/count_tokens?beta=true');
  });

  // ── 维度 5：墓碑 TTL、先 delete 再 set、脱敏正则、极短 Key ──────────────────────
  await check('5. 双池墓碑 TTL、极短 Key 过滤与路径令牌脱敏正则（[Pp]/%252F/保留 ] }）', async () => {
    assert.ok(registry.computeTombstoneTtlMs() >= 360_000, '墓碑 TTL 至少 360s');
    assert.equal(registry.redactProxyPathTokens('{"u":"http://127.0.0.1:8789/p/AbCdEf123456"}'), '{"u":"http://127.0.0.1:8789/p/[REDACTED]"}');
    assert.equal(registry.redactProxyPathTokens('["/P/tokXYZ"]'), '["/p/[REDACTED]"]');
    assert.equal(registry.redactProxyPathTokens('url="\\/p\\/tokSlash123" ok=1'), 'url="/p/[REDACTED]" ok=1');
    assert.equal(registry.redactProxyPathTokens('q=%2Fp%2FtokEnc1;ok=1'), 'q=/p/[REDACTED];ok=1');
    assert.equal(registry.redactProxyPathTokens('q=%252FP%252FtokDblEnc}'), 'q=/p/[REDACTED]}');

    registry.resetProxyRouteRegistryForTest();
    const regShort = registry.registerIsolatedRoute({
      protocol: 'anthropic',
      boundPort: 8789,
      providerId: 'p-short',
      providerFp: 'fp-short',
      upstream: { baseURL: 'http://127.0.0.1:19992', authToken: 'abc12' }, // 5 字符 < 6
    });
    assert.equal(regShort.ok, true);
    registry.revokeRoutesByProvider('p-short');
    const secrets = registry.getProxyRouteRedactSecrets();
    assert.equal(secrets.includes('abc12'), false, '<6 字符极短 Key 不得进入全文正则脱敏池');
    assert.equal(secrets.includes(regShort.capToken), true, 'capToken 吊销后须留存墓碑池');
    assert.equal(secrets.includes(regShort.reqSecret), true, 'reqSecret 吊销后须留存墓碑池');
  });

  // ── 维度 6：provider-fp.key 原子硬链、双损坏优先级、隔离副本≤3、Agent 引用计数回收 ──
  await check('6. provider-fp.key 硬链排他创建、双损坏优先级、SHA-256 隔离副本≤3 与 Dispatcher 引用计数回收', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r376-fp-'));
    try {
      const keyPath = path.join(tmpDir, 'provider-fp.key');
      const k1 = await sessionProviders.loadOrCreateProviderFpKey({ keyPath });
      assert.equal(Buffer.isBuffer(k1), true);
      assert.equal(k1.length, 32);
      const k2 = await sessionProviders.loadOrCreateProviderFpKey({ keyPath });
      assert.equal(Buffer.compare(k1, k2), 0, '跨次读取须稳定返回同一 32 字节密钥');

      // 异常尺寸严格 409 PROVIDER_FP_KEY_CORRUPT
      fs.writeFileSync(keyPath, 'short-bad-key');
      await assert.rejects(
        () => sessionProviders.loadOrCreateProviderFpKey({ keyPath }),
        (err) => err?.status === 409 && err?.code === 'PROVIDER_FP_KEY_CORRUPT',
      );

      // 损坏存储表最多 3 份 SHA-256 去重隔离副本
      const storePath = path.join(tmpDir, 'session-providers.json');
      for (const bad of ['{bad-1', '{bad-1', '{bad-2', '{bad-3', '{bad-4']) {
        fs.writeFileSync(storePath, bad, 'utf8');
        await assert.rejects(
          () => sessionProviders.readSessionProvidersStore({ bypassCache: true, storePath }),
          (err) => err?.status === 409 && err?.code === 'SESSION_PROVIDER_STORE_CORRUPT',
        );
      }
      const quarantineFiles = fs.readdirSync(tmpDir).filter((n) => n.startsWith('session-providers.corrupt-'));
      assert.equal(quarantineFiles.length, 3, `隔离副本数须严格上限 3，实际 ${quarantineFiles.length}`);

      // 未损坏态调用 reset（即使 key 损坏）仍返 409 SESSION_PROVIDER_STORE_NOT_CORRUPT
      fs.writeFileSync(storePath, JSON.stringify({ version: 1, bindings: {}, drafts: {} }), 'utf8');
      await assert.rejects(
        () => sessionProviders.resetSessionProviderStore({ confirmReset: true, storePath }),
        (err) => err?.status === 409 && err?.code === 'SESSION_PROVIDER_STORE_NOT_CORRUPT',
      );

      // Key 轮换（不同 providerFp）Dispatcher 引用计数精确增减与归零回收
      registry.resetProxyRouteRegistryForTest();
      const r1 = registry.registerIsolatedRoute({
        protocol: 'anthropic', boundPort: 8789, providerId: 'p-rot', providerFp: 'fp-v1',
        upstream: { baseURL: 'http://127.0.0.1:19993', authToken: 'sk-rot-111111' },
      });
      const r2 = registry.registerIsolatedRoute({
        protocol: 'anthropic', boundPort: 8789, providerId: 'p-rot', providerFp: 'fp-v1',
        upstream: { baseURL: 'http://127.0.0.1:19993', authToken: 'sk-rot-111111' },
      });
      const snap1 = registry.getDispatcherPoolSnapshotForTest();
      assert.equal(snap1['fp-v1|1|1']?.refCount, 2, '同 fp 两条活跃路由 refCount 须为 2');

      registry.revokeRouteById(r1.routeId);
      assert.equal(registry.getDispatcherPoolSnapshotForTest()['fp-v1|1|1']?.refCount, 1);

      const r3 = registry.registerIsolatedRoute({
        protocol: 'anthropic', boundPort: 8789, providerId: 'p-rot', providerFp: 'fp-v2',
        upstream: { baseURL: 'http://127.0.0.1:19993', authToken: 'sk-rot-222222' },
      });
      registry.revokeRouteById(r2.routeId);
      const snapAfter = registry.getDispatcherPoolSnapshotForTest();
      assert.equal(snapAfter['fp-v1|1|1'], undefined, '旧 fp 归零后须回收关闭旧 Dispatcher');
      assert.equal(snapAfter['fp-v2|1|1']?.refCount, 1, '新 fp 独立持新 Dispatcher');
      registry.revokeRouteById(r3.routeId);
      assert.deepEqual(registry.getDispatcherPoolSnapshotForTest(), {});
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ── 维度 7：expectedRevision 复核、inFlightControllers.abort()、cc-switch WAL ──
  await check('7. providerRevision 自增、inFlightControllers.abort() 与 cc-switch.db -wal ENOENT/BigInt 探测', async () => {
    registry.resetProxyRouteRegistryForTest();
    const revBefore = registry.getProviderRevision('p-rev');
    const reg = registry.registerIsolatedRoute({
      protocol: 'anthropic', boundPort: 8789, providerId: 'p-rev', providerFp: 'fp-rev',
      upstream: { baseURL: 'http://127.0.0.1:19994', authToken: 'sk-rev-123456' },
    });
    const ac = new AbortController();
    reg.entry.inFlightControllers.add(ac);
    let aborted = false;
    ac.signal.addEventListener('abort', () => { aborted = true; });

    const out = registry.revokeRoutesByProvider('p-rev');
    assert.equal(out.revision, revBefore + 1);
    assert.equal(registry.getProviderRevision('p-rev'), revBefore + 1);
    assert.equal(aborted, true, '吊销路由必须同步触发全部 inFlightControllers.abort()');

    // SQLite WAL 探测：无 -wal 归一化 + WAL 写入后 BigInt 变更检出
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r376-wal-'));
    try {
      const dbPath = path.join(dbDir, 'cc-switch.db');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT, app_type TEXT, settings_config TEXT)');
      const s0 = await sessionProviders.statCcSwitchDbSnapshot(dbPath);
      assert.equal(s0.ok, true);
      assert.equal(s0.wal.walExists, false, '缺失 -wal 时须归一化为 walExists: false');

      db.exec('PRAGMA journal_mode=WAL;');
      db.exec("INSERT INTO providers VALUES ('p1', 'P1', 'claude', '{}');");
      const s1 = await sessionProviders.statCcSwitchDbSnapshot(dbPath);
      assert.equal(s1.ok, true);
      assert.equal(s1.wal.walExists, true);
      assert.equal(typeof s1.wal.mtimeNs, 'bigint');
      assert.equal(typeof s1.wal.size, 'bigint');

      db.exec("INSERT INTO providers VALUES ('p2', 'P2', 'claude', '{}');");
      const s2 = await sessionProviders.statCcSwitchDbSnapshot(dbPath);
      assert.notEqual(s2.signature, s1.signature, 'WAL 追加写入须改变快照签名');
      db.close();
    } finally {
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });

  // ── 维度 8：per-session 短锁防毒化/字典序/回收、draftId+sessionId 忽略、count_tokens 复合键 ──
  await check('8. per-session 短锁防毒化/字典序无死锁/队尾回收、draftId+sessionId 忽略与 count_tokens 复合键隔离', async () => {
    // 防毒化：前序抛错不影响后续排队任务
    await assert.rejects(() => sessionProviders.withSessionBindingLock('session:s1', async () => {
      throw new Error('boom');
    }), /boom/);
    const okAfterErr = await sessionProviders.withSessionBindingLock('session:s1', async () => 'recovered');
    assert.equal(okAfterErr, 'recovered');

    // 字典序多键并发加锁无死锁且全部结束后 Map 键清零
    const seq = [];
    await Promise.all([
      sessionProviders.withSessionBindingLock(['session:s2', 'draft:d2'], async () => {
        seq.push('a');
        await new Promise((r) => setTimeout(r, 15));
      }),
      sessionProviders.withSessionBindingLock(['draft:d2', 'session:s2'], async () => {
        seq.push('b');
      }),
    ]);
    assert.equal(seq.length, 2);
    assert.equal(sessionProviders.getActiveBindingLockCountForTest(), 0, '短锁释放后须回收 Map 键');

    // 同时带 sessionId 与 draftId 时忽略 draftId
    sessionProviders.resetSessionProvidersMemoryStateForTest();
    const customPath = path.join(TEST_HOME, '.claude-gui', 'custom-providers.json');
    fs.mkdirSync(path.dirname(customPath), { recursive: true });
    fs.writeFileSync(customPath, JSON.stringify([{
      id: 'p-draft-ignore', name: 'DraftIgnore', type: 'anthropic',
      baseURL: 'http://127.0.0.1:19995', apiKey: 'sk-draft-ignore-1234', models: ['m1'], defaultModel: 'm1',
    }]), 'utf8');
    await sessionProviders.setSessionProviderBinding('draft-xyz', { providerId: 'p-draft-ignore', draft: true });
    const ctxBoth = await sessionProviders.resolveSessionRuntimeContext({
      sessionId: 'formal-unbound-sid',
      draftId: 'draft-xyz',
    });
    assert.equal(ctxBoth.mode, 'global', '同时携带正式 sessionId 与 draftId 时必须忽略 draftId');

    // count_tokens 复合键 providerFp + '\0' + model 隔离
    contextTokens.recordCountTokensOutcome({ providerFp: 'fp-alpha', model: 'shared-model', estimated: true, inputTokens: 111 });
    contextTokens.recordCountTokensOutcome({ providerFp: 'fp-beta', model: 'shared-model', estimated: false, inputTokens: 222 });
    const hitA = contextTokens.latestCountTokensOutcome('shared-model', { providerFp: 'fp-alpha' });
    const hitB = contextTokens.latestCountTokensOutcome('shared-model', { providerFp: 'fp-beta' });
    assert.equal(hitA?.estimated, true);
    assert.equal(hitA?.inputTokens, 111);
    assert.equal(hitB?.estimated, false);
    assert.equal(hitB?.inputTokens, 222);
  });

  // ── 维度 9：L471 前 !isLocalReq 短路顺序、静态 /reset 先于 :sessionId、双轨匹配 ──
  await check('9. server/index.js !isLocalReq 短路位于 301 之前且静态 /reset 注册先于 :sessionId', async () => {
    const indexSrc = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
    const shortCircuitIdx = indexSrc.indexOf('if (!isSessionProviderEndpoint(req)) return next();');
    const redirect301Idx = indexSrc.indexOf("res.redirect(301, `https://${hostOnly}${req.originalUrl}`)");
    assert.ok(shortCircuitIdx > 0, 'server/index.js 必须存在会话服务商端点 !isLocalReq 短路');
    assert.ok(redirect301Idx > 0, 'server/index.js 应存在隧道 301 重定向中间件');
    assert.ok(shortCircuitIdx < redirect301Idx, '!isLocalReq 短路必须严格位于隧道 http->https 301 之前');

    const routeSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'session-providers.js'), 'utf8');
    const resetIdx = routeSrc.indexOf("router.post('/sessions/provider-bindings/reset'");
    const dynGetIdx = routeSrc.indexOf("router.get('/sessions/:sessionId/provider'");
    assert.ok(resetIdx > 0 && dynGetIdx > 0 && resetIdx < dynGetIdx, '静态 /reset 必须注册在动态 :sessionId 之前');

    assert.equal(localOnlyGate.isSessionProviderEndpoint({ normalizedPath: '/API/SESSIONS/abc/PROVIDER/' }), true);
    assert.equal(localOnlyGate.isSessionProviderEndpoint({ literalPath: '/api/sessions/provider-bindings/reset' }), true);
    assert.equal(localOnlyGate.isSessionProviderEndpoint({ normalizedPath: '/api/sessions/abc/messages' }), false);
  });

  // ── 维度 10：tmp-settings EPERM/ESRCH 清扫、shuttingDown 阻断、默认 maxConnections、windowsHide ──
  await check('10. tmp-settings 区分 EPERM/ESRCH 清扫、shuttingDown 阻断、三路代理超时配置与零新增依赖', async () => {
    const sweepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r376-sweep-'));
    try {
      const aliveFile = path.join(sweepDir, 'cgui-sp-10001-alive.json');
      const deadFile = path.join(sweepDir, 'cgui-sp-10002-dead.json');
      const oldAliveFile = path.join(sweepDir, 'cgui-sp-10003-old.json');
      const otherFile = path.join(sweepDir, 'unrelated.json');
      fs.writeFileSync(aliveFile, '{}');
      fs.writeFileSync(deadFile, '{}');
      fs.writeFileSync(oldAliveFile, '{}');
      fs.writeFileSync(otherFile, '{}');
      const oldTime = new Date(Date.now() - 25 * 3600_000);
      fs.utimesSync(oldAliveFile, oldTime, oldTime);

      const mockKill = (pid, sig) => {
        assert.equal(sig, 0);
        if (pid === 10001 || pid === 10003) {
          const e = new Error('EPERM'); e.code = 'EPERM'; throw e; // 进程存活但无权发信号 → 跳过（除非超龄）
        }
        const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; // 进程已退出 → 可删
      };
      const res = await sessionProviders.sweepOrphanTmpSettings({ dir: sweepDir, killImpl: mockKill });
      assert.equal(fs.existsSync(aliveFile), true, 'EPERM（进程存活且未超龄）必须跳过');
      assert.equal(fs.existsSync(deadFile), false, 'ESRCH（已退出）必须清理');
      assert.equal(fs.existsSync(oldAliveFile), false, '超龄 >24h 孤儿文件必须清理');
      assert.equal(fs.existsSync(otherFile), true, '非本模块临时文件必须跳过');
      assert.equal(res.removed, 2);
    } finally {
      fs.rmSync(sweepDir, { recursive: true, force: true });
    }

    // shuttingDown 阻断
    registry.setProxyRegistryShuttingDownForTest(true);
    try {
      const startBlocked = await registry.ensureProxyStarted('anthropic');
      assert.equal(startBlocked.ok, false);
      assert.equal(startBlocked.status, 503);
      assert.equal(startBlocked.code, 'PROXY_START_FAILED');
      const regBlocked = registry.registerIsolatedRoute({
        protocol: 'anthropic', boundPort: 8789, providerId: 'p', providerFp: 'fp',
        upstream: { baseURL: 'http://127.0.0.1:19996', authToken: 'sk-123456' },
      });
      assert.equal(regBlocked.ok, false);
      assert.equal(regBlocked.status, 503);
    } finally {
      registry.setProxyRegistryShuttingDownForTest(false);
    }

    // 静态检查三路代理超时配置、无 maxConnections = 0、配对导入 undici、chat.js windowsHide
    for (const rel of ['server/services/anthropic-proxy.js', 'server/services/openai-proxy.js', 'server/services/gemini-proxy.js']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /from 'undici'/, `${rel} 须直接导入 undici`);
      assert.match(src, /keepAliveTimeout = 65_000/, `${rel} 须设置 keepAliveTimeout = 65_000`);
      assert.match(src, /headersTimeout = 70_000/, `${rel} 须设置 headersTimeout = 70_000`);
      assert.match(src, /requestTimeout = 0/, `${rel} 须设置 requestTimeout = 0`);
      assert.doesNotMatch(src, /maxConnections\s*=\s*0/, `${rel} 禁止设置 maxConnections = 0`);
    }
    const chatSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'chat.js'), 'utf8');
    assert.match(chatSrc, /if \(opts\.windowsHide === undefined\) opts\.windowsHide = true;/, 'claudeSpawn 须默认 windowsHide: true');
  });

  // ── 维度 11：childEnv/argv 零路由凭据暴露、0o600 私有 --settings 旁路隔离与 requireSettingsApplied Fail-Closed ──
  await check('11. childEnv/argv 零 capToken/reqSecret 暴露、旁路 0o600 --settings 传递与 settings_applied Fail-Closed', async () => {
    const chatSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'chat.js'), 'utf8');
    const histSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'session-history.js'), 'utf8');

    // 主会话冷启与旁路任务禁止往任何子进程 env 写入 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY
    assert.doesNotMatch(
      chatSrc,
      /\b(?:childEnv|btwChildEnv|ctxChildEnv)\s*\.\s*ANTHROPIC_(?:BASE_URL|AUTH_TOKEN|API_KEY)\s*=/,
      'chat.js 严禁将代理路由或凭据写入子进程 childEnv',
    );
    assert.doesNotMatch(
      histSrc,
      /\benv\s*\.\s*ANTHROPIC_(?:BASE_URL|AUTH_TOKEN|API_KEY)\s*=/,
      'session-history.js 严禁将代理路由或凭据写入子进程 env',
    );

    // requireSettingsApplied 必须覆盖 providerEnvOverlay !== null
    assert.match(
      chatSrc,
      /requireSettingsApplied\s*=\s*Boolean\(\s*mcpjsonLayer\s*\|\|\s*permissionsLayer\s*\|\|\s*providerEnvOverlay\s*!==\s*null\s*\)/,
      'chat.js 须将 providerEnvOverlay !== null 纳入 requireSettingsApplied Fail-Closed 守卫',
    );

    // 行为核验：verifyInitHandshake 在 requireSettingsApplied:true 且 CLI 未回执 settings_applied:true 时立即 Fail-Closed
    const chatMod = await import('../../server/routes/chat.js');
    let okCalled = false;
    let errCaught = null;
    await assert.rejects(
      chatMod.verifyInitHandshake(Promise.resolve({ settings_applied: false }), {
        requireSettingsApplied: true,
        onOk: () => { okCalled = true; },
        onErr: (e) => { errCaught = e; },
      }),
      /未确认加载会话安全设置层/,
    );
    assert.equal(okCalled, false, 'settings_applied !== true 时不得回调 onOk');
    assert.ok(errCaught instanceof Error, 'settings_applied !== true 时必须同步触发 onErr');

    let okCalled2 = false;
    await assert.rejects(
      chatMod.verifyInitHandshake(Promise.resolve({}), {
        requireSettingsApplied: true,
        onOk: () => { okCalled2 = true; },
      }),
      /未确认加载会话安全设置层/,
    );
    assert.equal(okCalled2, false);

    let okCalled3 = false;
    const initRes = await chatMod.verifyInitHandshake(Promise.resolve({ settings_applied: true }), {
      requireSettingsApplied: true,
      onOk: () => { okCalled3 = true; },
    });
    assert.equal(okCalled3, true);
    assert.equal(initRes.settings_applied, true);

    // 行为核验：composeSessionSettingsLayer 仅经 options.settings.env 携带隔离路由（不含于 childEnv）
    const overlay = sessionProviders.buildSessionProviderEnvOverlay({
      runtimeCtx: { mode: 'session', isOfficial: false, model: 'claude-test-1' },
      proxyBaseUrl: 'http://127.0.0.1:8789/p/abcdef1234567890abcdef1234567890',
      reqSecret: 'secret-req-token-check',
      model: 'claude-test-1',
      promptCacheOn: false,
    });
    const layer = chatMod.composeSessionSettingsLayer({ providerEnvOverlay: overlay });
    assert.equal(layer.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8789/p/abcdef1234567890abcdef1234567890');
    assert.equal(layer.env.ANTHROPIC_AUTH_TOKEN, 'secret-req-token-check');
    assert.equal(layer.env.ANTHROPIC_API_KEY, '');

    // 行为核验：writePrivateTmpSettingsFile 以 0o600 落盘，路径本身零 capToken/reqSecret，清理后文件消失
    const tmpFile = await sessionProviders.writePrivateTmpSettingsFile(layer);
    try {
      assert.ok(!tmpFile.includes('abcdef1234567890abcdef1234567890'), '临时设置文件路径不得含 capToken');
      assert.ok(!tmpFile.includes('secret-req-token-check'), '临时设置文件路径不得含 reqSecret');
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(tmpFile).mode & 0o777, 0o600, '私有 --settings 临时文件必须为 0o600');
      }
      const parsed = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
      assert.equal(parsed.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8789/p/abcdef1234567890abcdef1234567890');
      assert.equal(parsed.env.ANTHROPIC_AUTH_TOKEN, 'secret-req-token-check');
    } finally {
      await sessionProviders.removeTmpSettingsFileWithRetry(tmpFile);
    }
    assert.equal(fs.existsSync(tmpFile), false, '清理后私有临时设置文件须立即删除');
  });
} finally {
  registry.resetProxyRouteRegistryForTest();
  sessionProviders.resetSessionProvidersMemoryStateForTest();
  if (ORIG_HOME !== undefined) process.env.HOME = ORIG_HOME; else delete process.env.HOME;
  if (ORIG_USERPROFILE !== undefined) process.env.USERPROFILE = ORIG_USERPROFILE; else delete process.env.USERPROFILE;
  if (ORIG_CLAUDE_CONFIG_DIR !== undefined) process.env.CLAUDE_CONFIG_DIR = ORIG_CLAUDE_CONFIG_DIR;
  try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch {}
}

console.log(`\ncheck-r376-session-provider-isolation: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
