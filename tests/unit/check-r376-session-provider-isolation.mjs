#!/usr/bin/env node
// r376-session-provider-isolation 全面白盒单测（覆盖封板设计方案 §7.2 全部 10 项必测维度 + R1/R2/R3 双终审安全加固 12 项，共 22 项）。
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

console.log('r376-session-provider-isolation 白盒单测（§7.2 10 项 + R1/R2/R3 安全加固 12 项 + 跨平台兼容 2 项，共 24 项）');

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

  // ── 维度 12（M1）：权限切档与挂起卡重裁按会话独立绑定派生 isOfficial ──
  await check('12. [M1] 权限切档按会话独立绑定派生 isOfficial（第三方 auto 拒 409、官方槽放行 200、损坏/失效返 409）', async () => {
    const chatMod = await import('../../server/routes/chat.js');
    const claudeDir = path.join(TEST_HOME, '.claude');
    const guiDir = path.join(TEST_HOME, '.claude-gui');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(guiDir, { recursive: true });
    // 全局设为官方、且关闭第三方 auto 总开关
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ env: {} }), 'utf8');
    fs.writeFileSync(path.join(guiDir, 'prefs.json'), JSON.stringify({ thirdPartyAuto: false }), 'utf8');
    fs.writeFileSync(path.join(guiDir, 'custom-providers.json'), JSON.stringify([{
      id: 'm1-tp-1',
      name: 'M1 TP',
      type: 'anthropic',
      baseURL: 'http://127.0.0.1:19991',
      apiKey: 'sk-m1-tp-secret',
      models: ['m1-model'],
      defaultModel: 'm1-model',
    }], null, 2), 'utf8');

    sessionProviders.resetSessionProvidersMemoryStateForTest();
    const sidTp = 'sid-m1-thirdparty';
    await sessionProviders.setSessionProviderBinding(sidTp, { providerId: 'm1-tp-1' });

    const rTp = await chatMod.resolveSessionIsOfficialForPermissionMode(sidTp, new Map());
    assert.equal(rTp.ok, true);
    assert.equal(rTp.isOfficial, false, '全局官方下独立绑定第三方会话的 isOfficial 必须为 false');

    // respondPermissionModeSwitch 切 auto 须因单会话为第三方而返 409 THIRD_PARTY_AUTO_DISABLED
    let status1 = 200;
    let body1 = null;
    const mockRes1 = {
      status(code) { status1 = code; return this; },
      json(payload) { body1 = payload; return this; },
    };
    await chatMod.respondPermissionModeSwitch(mockRes1, sidTp, 'auto', sidTp.toLowerCase(), new Map(), { sessionIsOfficial: rTp.isOfficial });
    assert.equal(status1, 409);
    assert.equal(body1?.code, 'THIRD_PARTY_AUTO_DISABLED');

    // 反例：全局改为第三方，但会话存活官方槽位（providerMode:'session', thirdPartyProvider:false）→ 必须识别为官方并放行 auto
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:19992' } }), 'utf8');
    const sidOff = 'sid-m1-official-slot';
    const fakeProcs = new Map([[
      'proc-m1-off',
      {
        runId: 'proc-m1-off',
        sessionId: sidOff,
        providerMode: 'session',
        thirdPartyProvider: false,
        pumpEnded: false,
        exitCode: null,
        closing: false,
        idle: true,
        guiMode: 'default',
        query: { setPermissionMode: async () => ({ mode: 'auto' }) },
      },
    ]]);
    const rOff = await chatMod.resolveSessionIsOfficialForPermissionMode(sidOff, fakeProcs);
    assert.equal(rOff.ok, true);
    assert.equal(rOff.isOfficial, true, '全局第三方下存活官方独立绑定槽位必须判定为 isOfficial=true');
    let status2 = 200;
    let body2 = null;
    const mockRes2 = {
      status(code) { status2 = code; return this; },
      json(payload) { body2 = payload; return this; },
    };
    await chatMod.respondPermissionModeSwitch(mockRes2, sidOff, 'auto', sidOff.toLowerCase(), fakeProcs, { sessionIsOfficial: rOff.isOfficial });
    assert.equal(status2, 200);
    assert.equal(body2?.ok, true);

    // 绑定失效（删除服务商）→ 必须返 409 SESSION_PROVIDER_UNAVAILABLE，严禁静默回退全局
    fs.writeFileSync(path.join(guiDir, 'custom-providers.json'), '[]', 'utf8');
    const rInvalid = await chatMod.resolveSessionIsOfficialForPermissionMode(sidTp, new Map());
    assert.equal(rInvalid.ok, false);
    assert.equal(rInvalid.status, 409);
    assert.equal(rInvalid.code, 'SESSION_PROVIDER_UNAVAILABLE');

    // 清理并恢复全局官方 settings.json
    await sessionProviders.deleteSessionProviderBinding(sidTp);
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ env: {} }), 'utf8');
  });

  // ── 维度 13（M2）：POST /api/chat 短临界区 withSessionBindingLock + 占位互斥 + 挂载前一致性复核 ──
  await check('13. [M2] POST /api/chat 接入短临界区 withSessionBindingLock、冷启占位互斥与挂槽前一致性复核', async () => {
    const chatSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'chat.js'), 'utf8');
    assert.match(chatSrc, /withSessionBindingLock\(bindingLockKey,\s*resolveAndReserveBinding\)/, 'chat.js 须在短临界区经 withSessionBindingLock 执行解析与占位');
    assert.match(chatSrc, /if \(pendingColdStartBindings\.has\(targetSidKey\)\) return true;/, 'isSessionBusy 须实时感知 pendingColdStartBindings 占位');
    assert.match(chatSrc, /const bindingDrifted = \(/, 'chat.js 须在挂槽前执行绑定一致性与 revision 复核');

    // 行为并发验证：冷启短临界区登记占位期间，并发 PUT /provider 排在同一 withSessionBindingLock 后立即被 409 SESSION_BUSY 拦截
    const guiDir = path.join(TEST_HOME, '.claude-gui');
    fs.mkdirSync(guiDir, { recursive: true });
    fs.writeFileSync(path.join(guiDir, 'custom-providers.json'), JSON.stringify([{
      id: 'm2-tp-1',
      name: 'M2 TP',
      type: 'anthropic',
      baseURL: 'http://127.0.0.1:19993',
      apiKey: 'sk-m2-tp-secret',
      models: ['m2-m1'],
      defaultModel: 'm2-m1',
    }], null, 2), 'utf8');

    const sidM2 = 'sid-m2-race';
    let coldBusy = false;
    sessionProviders.registerSessionSlotBridge({
      isSessionBusy: (id) => id === sidM2 && coldBusy,
      hasLiveOrIdleSlot: () => false,
      closeIdleSlotsForSession: () => {},
    });
    const order = [];
    let releaseShortLock;
    const lockGate = new Promise((r) => { releaseShortLock = r; });
    const coldTask = sessionProviders.withSessionBindingLock(`session:${sidM2}`, async () => {
      order.push('cold:enter');
      await lockGate;
      coldBusy = true;
      order.push('cold:reserved');
    });
    const putTask = sessionProviders.setSessionProviderBinding(sidM2, { providerId: 'm2-tp-1' })
      .then(() => { order.push('put:ok'); return { ok: true }; })
      .catch((e) => { order.push(`put:${e.code}`); return { ok: false, status: e.status, code: e.code }; });
    await new Promise((r) => setTimeout(r, 20));
    releaseShortLock();
    const [, putRes] = await Promise.all([coldTask, putTask]);
    assert.deepEqual(order, ['cold:enter', 'cold:reserved', 'put:SESSION_BUSY']);
    assert.equal(putRes.ok, false);
    assert.equal(putRes.status, 409);
    assert.equal(putRes.code, 'SESSION_BUSY');
    coldBusy = false;
  });

  // ── 维度 14（M3）：openai-proxy 分支 A 独立 upstreamNoVision / buildOpenAIRequest 隔离 ──
  await check('14. [M3] openai-proxy 分支 A 独立 targetUpstream 视觉判定隔离，零读/零污染全局 upstream', async () => {
    const imgReqBody = {
      model: 'gpt-4o',
      stream: false,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
        ],
      }],
    };
    // 场景 A：全局为无视觉 DeepSeek，分支 A 为支持视觉的自定义快照 → 分支 A 必须保留 image_url
    openaiProxy.setOpenAIUpstream({ baseURL: 'https://api.deepseek.com/v1', apiKey: 'sk-global-ds', model: 'deepseek-chat' });
    assert.equal(openaiProxy.upstreamNoVision('deepseek-chat'), true, '全局 DeepSeek 应判定无视觉');
    const isoVisionSnap = { baseURL: 'https://vision-isolated.example/v1', model: 'gpt-4o' };
    assert.equal(openaiProxy.upstreamNoVision('gpt-4o', isoVisionSnap), false, '分支 A 视觉快照必须不受全局 DeepSeek 污染');
    const reqIsoVision = openaiProxy.buildOpenAIRequest(imgReqBody, isoVisionSnap);
    const partsA = reqIsoVision.messages[0].content;
    assert.ok(Array.isArray(partsA) && partsA.some((p) => p.type === 'image_url'), '分支 A 视觉快照请求须保留 image_url');

    // 场景 B：全局为支持视觉网关，分支 A 为无视觉 DeepSeek 快照 → 分支 A 必须剥图且不得污染全局缓存
    openaiProxy.setOpenAIUpstream({ baseURL: 'https://global-vision.example/v1', apiKey: 'sk-global-vis', model: 'gpt-4o' });
    assert.equal(openaiProxy.upstreamNoVision('gpt-4o'), false);
    const isoDeepSeekSnap = { baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat' };
    const reqIsoDs = openaiProxy.buildOpenAIRequest({ ...imgReqBody, model: 'deepseek-chat' }, isoDeepSeekSnap);
    const contentB = reqIsoDs.messages[0].content;
    const flatB = typeof contentB === 'string' ? contentB : JSON.stringify(contentB);
    assert.ok(flatB.includes('不支持视觉输入'), '分支 A 无视觉快照须剥除图片为占位文本');
    assert.ok(!flatB.includes('image_url'), '分支 A 无视觉快照不得保留 image_url');
    assert.equal(openaiProxy.upstreamNoVision('gpt-4o'), false, '分支 A 判定后全局视觉缓存不得被污染');

    // 确认 chat.js 主路径、steer 与 queue 均传入会话级 noVision
    const chatSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'chat.js'), 'utf8');
    assert.match(chatSrc, /planTurnContent\(turnPrompt, \(\) => model, \{ noVision: sessionNoVision \}\)/);
    assert.match(chatSrc, /preHit\?\.slot\?\.noVisionFn \? \{ noVision: preHit\.slot\.noVisionFn \} : undefined/);
    assert.match(chatSrc, /busyHit\?\.slot\?\.noVisionFn \? \{ noVision: busyHit\.slot\.noVisionFn \} : undefined/);
  });

  // ── 维度 15（M4 & S4 & Judge S1）：第三方覆写层自动审核与归因头、promptSuggestions 隔离与 /model-window ──
  await check('15. [M4/S4/Judge S1] 单会话覆写层独立计算自动审核与归因头、输入预测会话级隔离与 /model-window 显式不可用', async () => {
    const chatMod = await import('../../server/routes/chat.js');
    const predictMod = await import('../../server/services/input-predict.js');

    // M4: 第三方 + thirdPartyAutoEnabled=true
    const ovOn = sessionProviders.buildSessionProviderEnvOverlay({
      runtimeCtx: { mode: 'session', isOfficial: false, model: 'm-req', descriptor: { defaultModel: 'm-def', tierModels: { sonnet: 'm-sonnet' } } },
      proxyBaseUrl: 'http://127.0.0.1:8789/p/1234567890abcdef1234567890abcdef',
      reqSecret: 'sec-m4',
      model: 'm-req',
      promptCacheOn: false,
      thirdPartyAutoEnabled: true,
    });
    assert.equal(ovOn.CLAUDE_CODE_ATTRIBUTION_HEADER, '0', '第三方覆写层必须显式写 CLAUDE_CODE_ATTRIBUTION_HEADER=0');
    assert.equal(ovOn.CLAUDE_CODE_AUTO_MODE_SERVER, '0');
    assert.equal(ovOn.CLAUDE_CODE_AUTO_MODE_MODEL, 'm-sonnet', '自动审核模型须优先取本会话 descriptor.tierModels.sonnet');

    // M4: 无 sonnet 回退 effModel / defaultModel
    const ovFallback = sessionProviders.buildSessionProviderEnvOverlay({
      runtimeCtx: { mode: 'session', isOfficial: false, model: 'm-req', descriptor: { defaultModel: 'm-def' } },
      proxyBaseUrl: 'http://127.0.0.1:8789/p/1234567890abcdef1234567890abcdef',
      reqSecret: 'sec-m4',
      model: 'm-req',
      thirdPartyAutoEnabled: true,
    });
    assert.equal(ovFallback.CLAUDE_CODE_AUTO_MODE_MODEL, 'm-req');

    // M4: 第三方 + thirdPartyAutoEnabled=false
    const ovOff = sessionProviders.buildSessionProviderEnvOverlay({
      runtimeCtx: { mode: 'session', isOfficial: false, model: 'm-req', descriptor: { defaultModel: 'm-def', tierModels: { sonnet: 'm-sonnet' } } },
      proxyBaseUrl: 'http://127.0.0.1:8789/p/1234567890abcdef1234567890abcdef',
      reqSecret: 'sec-m4',
      thirdPartyAutoEnabled: false,
    });
    assert.equal(ovOff.CLAUDE_CODE_ATTRIBUTION_HEADER, '0');
    assert.equal(ovOff.CLAUDE_CODE_AUTO_MODE_SERVER, '');
    assert.equal(ovOff.CLAUDE_CODE_AUTO_MODE_MODEL, '');

    // M4: 独立绑定官方 → 三者全置空串清空第三方残留
    const ovOfficial = sessionProviders.buildSessionProviderEnvOverlay({
      runtimeCtx: { mode: 'session', isOfficial: true, model: 'claude-sonnet-4-6' },
      thirdPartyAutoEnabled: true,
    });
    assert.equal(ovOfficial.CLAUDE_CODE_ATTRIBUTION_HEADER, '');
    assert.equal(ovOfficial.CLAUDE_CODE_AUTO_MODE_SERVER, '');
    assert.equal(ovOfficial.CLAUDE_CODE_AUTO_MODE_MODEL, '');

    // S4: resolvePromptSuggestions & decideTurnPromptSuggest 接入会话级 isOfficial
    assert.equal(chatMod.resolvePromptSuggestions('auto', false), false);
    assert.equal(chatMod.resolvePromptSuggestions('auto', true), true);
    assert.equal(chatMod.resolvePromptSuggestions(true, false), true);
    assert.equal(chatMod.resolvePromptSuggestions(false, true), false);
    const decTpOnGlobalOff = predictMod.decideTurnPromptSuggest('auto', {
      isOfficialOverride: false,
      channelInfo: { channel: 'native', isOfficial: true, providerFp: 'fp-global-off' },
      prefs: { enhanced: false },
    });
    assert.equal(decTpOnGlobalOff.suggestOn, false, '全局官方下独立绑定第三方会话默认 auto 档不得开启官方原生预测');

    // Judge S1: /model-window 异常时不回退全局
    const chatSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'chat.js'), 'utf8');
    assert.match(chatSrc, /return res\.json\(\{ window: null, source: null, unavailable: true \}\);/);
  });

  // ── 维度 16（M5 / M6 / S1 / S2 / S3）：换绑立即关空闲槽、cc-switch 篡改吊销路由、Keychain 隔离、异步进程树与删会话清孤儿路由 ──
  await check('16. [M5/M6/S1/S2/S3] 换绑立即关空闲槽、cc-switch 篡改即吊销路由、Keychain 隔离、异步进程树与删会话清孤儿路由', async () => {
    registry.resetProxyRouteRegistryForTest();
    sessionProviders.resetSessionProvidersMemoryStateForTest();
    const guiDir = path.join(TEST_HOME, '.claude-gui');
    fs.mkdirSync(guiDir, { recursive: true });
    fs.writeFileSync(path.join(guiDir, 'custom-providers.json'), JSON.stringify([
      { id: 'm5-p1', name: 'M5 P1', type: 'anthropic', baseURL: 'http://127.0.0.1:19994', apiKey: 'sk-m5-1', models: ['m5-1'], defaultModel: 'm5-1' },
      { id: 'm5-p2', name: 'M5 P2', type: 'anthropic', baseURL: 'http://127.0.0.1:19995', apiKey: 'sk-m5-2', models: ['m5-2'], defaultModel: 'm5-2' },
    ], null, 2), 'utf8');

    // M5: 换绑与恢复全局落盘后立即调用 closeIdleSlotsForSession，且连续换绑→改密重授→恢复全局 rebuildsProcess 保持准确
    const closedIdleSids = [];
    let simulatedIdleLive = true;
    sessionProviders.registerSessionSlotBridge({
      isSessionBusy: () => false,
      hasLiveOrIdleSlot: (sid) => sid === 'sid-m5-idle' && simulatedIdleLive,
      closeIdleSlotsForSession: (sid) => {
        closedIdleSids.push(sid);
        if (sid === 'sid-m5-idle') simulatedIdleLive = false;
      },
    });
    const rBind1 = await sessionProviders.setSessionProviderBinding('sid-m5-idle', { providerId: 'm5-p1' });
    assert.equal(rBind1.rebuildsProcess, true);
    assert.deepEqual(closedIdleSids, ['sid-m5-idle'], '换绑落盘后须立即关闭空闲常驻槽位');
    const rBind2 = await sessionProviders.setSessionProviderBinding('sid-m5-idle', { providerId: 'm5-p2' });
    assert.equal(rBind2.rebuildsProcess, true);
    const rGlobal = await sessionProviders.setSessionProviderBinding('sid-m5-idle', { providerId: null });
    assert.equal(rGlobal.rebuildsProcess, true);
    assert.equal(closedIdleSids.length, 3, '恢复跟随全局后须再次触发空闲槽关闭');

    // M5 静态校验：btw / context / title 快路径复用槽位前均调用 verifyLiveSlotProviderBinding
    const chatSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'chat.js'), 'utf8');
    const verifyCalls = (chatSrc.match(/verifyLiveSlotProviderBinding\(/g) || []).length;
    assert.ok(verifyCalls >= 3, `btw/context/title 三处快路径均须调用 verifyLiveSlotProviderBinding，当前=${verifyCalls}`);

    // M6: cc-switch.db 记录密钥篡改后 resolveSessionRuntimeContext 同步吊销原隔离路由
    const ccDir = path.join(TEST_HOME, '.cc-switch');
    fs.mkdirSync(ccDir, { recursive: true });
    const ccDbPath = path.join(ccDir, 'cc-switch.db');
    const db = new DatabaseSync(ccDbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        app_type TEXT,
        name TEXT,
        category TEXT,
        sort_index INTEGER DEFAULT 0,
        settings_config TEXT,
        is_current INTEGER DEFAULT 0
      );
      DELETE FROM providers;
    `);
    db.prepare('INSERT INTO providers (id, app_type, name, category, sort_index, settings_config, is_current) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('cc-m6-1', 'claude', 'CC M6', 'third_party', 1, JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:19996', ANTHROPIC_AUTH_TOKEN: 'sk-cc-m6-v1', ANTHROPIC_MODEL: 'm-cc' },
      }), 0);
    db.close();

    const ccPid = 'cc-m6-1';
    const ccBind = await sessionProviders.setSessionProviderBinding('sid-m6-cc', { providerId: ccPid });
    assert.equal(ccBind.ok, true);
    const ccRoute = registry.registerIsolatedRoute({
      protocol: 'anthropic',
      boundPort: 8789,
      providerId: ccPid,
      providerFp: ccBind.binding.providerFp,
      upstream: { baseURL: 'http://127.0.0.1:19996', authToken: 'sk-cc-m6-v1' },
      kind: 'session',
      sessionId: 'sid-m6-cc',
    });
    assert.equal(ccRoute.ok, true);
    assert.ok(registry.getRouteById(ccRoute.routeId), '篡改前隔离路由应存活');

    // 篡改 cc-switch.db 记录的密钥使 configSnapshotHash 不匹配
    const db2 = new DatabaseSync(ccDbPath);
    db2.prepare('UPDATE providers SET settings_config = ? WHERE id = ?')
      .run(JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:19996', ANTHROPIC_AUTH_TOKEN: 'sk-cc-m6-v2-changed', ANTHROPIC_MODEL: 'm-cc' },
      }), 'cc-m6-1');
    db2.close();

    await assert.rejects(
      sessionProviders.resolveSessionRuntimeContext({ sessionId: 'sid-m6-cc' }),
      (e) => e?.status === 409 && e?.code === 'SESSION_PROVIDER_UNAVAILABLE',
    );
    assert.equal(registry.getRouteById(ccRoute.routeId), null, 'cc-switch.db 变更失效时须同步吊销原隔离路由');

    // S1: 隔离 HOME 下 readLocalClaudeOAuthToken 不越界查宿主 macOS Keychain
    const spSrc = fs.readFileSync(path.join(ROOT, 'server', 'services', 'session-providers.js'), 'utf8');
    assert.match(spSrc, /userInfo\(\)\.homedir/, 'S1: readLocalClaudeOAuthToken 须比对 os.userInfo().homedir');
    assert.match(spSrc, /CLAUDE_CONFIG_DIR/, 'S1: readLocalClaudeOAuthToken 须排除非默认 CLAUDE_CONFIG_DIR');
    const tokInIsolatedHome = await sessionProviders.readLocalClaudeOAuthToken();
    assert.equal(tokInIsolatedHome, '', '隔离 TEST_HOME 无 .credentials.json 时不得越界读取宿主 Keychain');

    // S2: compact-segment / btw / context 的 onRevoked 均使用异步进程树终止 killTreeByPidAsync
    const histSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'session-history.js'), 'utf8');
    assert.match(histSrc, /killTreeByPidAsync\(proc\.pid\)/, 'S2: compact-segment onRevoked 须使用 killTreeByPidAsync');
    assert.match(chatSrc, /function killSideChildAsync\(proc\)[\s\S]{0,200}killTreeByPidAsync\(proc\.pid\)/, 'S2: chat.js killSideChildAsync 须经 killTreeByPidAsync 异步杀树');
    assert.ok((chatSrc.match(/killSideChildAsync\(proc\)/g) || []).length >= 5, 'S2: btw 与 context 旁路清理均须调用 killSideChildAsync(proc)');

    // S3: 混合大小写绑定 + 小写 sessionId 删除同步清理绑定与残留孤儿路由
    const mixedSid = 'Sid-MixedCase-S3-99';
    await sessionProviders.setSessionProviderBinding(mixedSid, { providerId: 'm5-p1' });
    const s3Route = registry.registerIsolatedRoute({
      protocol: 'anthropic',
      boundPort: 8789,
      providerId: 'm5-p1',
      providerFp: 'fp-s3',
      upstream: { baseURL: 'http://127.0.0.1:19994', authToken: 'sk-m5-1' },
      kind: 'session',
      sessionId: mixedSid,
    });
    assert.equal(s3Route.ok, true);
    const delOk = await sessionProviders.deleteSessionProviderBinding(mixedSid.toLowerCase());
    assert.equal(delOk, true, '小写 sessionId 删除须命中并清理混合大小写绑定记录');
    assert.equal(registry.getRouteById(s3Route.routeId), null, '删除会话须立即经 revokeRoutesBySession 吊销孤儿隔离路由');
    const afterDel = await sessionProviders.getSessionProviderBinding(mixedSid);
    assert.equal(afterDel.mode, 'global');
  });

  // ── 维度 17（M7）：移除 App.jsx 一刀切短路，独立绑定会话自身换绑触发温和提醒，全局切换不触发 ──
  await check('17. [M7] 独立绑定会话全局切换不弹提醒，自身换绑指纹变更触发温和提醒且切回/忽略自动消除', async () => {
    const appSrc = fs.readFileSync(path.join(ROOT, 'client', 'src', 'App.jsx'), 'utf8');
    assert.doesNotMatch(
      appSrc,
      /if\s*\(\s*sessionProviderBinding\?\.mode\s*===\s*'session'\s*\)\s*return\s*\{\s*mismatch:\s*false\s*\}/,
      'App.jsx 须移除对 sessionProviderBinding.mode === "session" 的一刀切短路',
    );
    const { detectProviderMismatch } = await import('../../client/src/utils/sessionNotices.js');
    const recordedX = { fp: 'fp-session-X', label: 'Provider X' };
    // 全局切换为 Y 时，独立绑定会话有效指纹仍为 fp-session-X → 不提醒
    const afterGlobalSwitch = detectProviderMismatch({
      hasHistory: true,
      currentProvider: { providerFp: 'fp-session-X', providerHint: 'custom', label: 'Provider X' },
      recordedSessionProvider: recordedX,
      sessionModel: 'claude-sonnet-4-6',
    });
    assert.equal(afterGlobalSwitch.mismatch, false, '切换全局服务商时独立绑定会话指纹不变，不得触发提醒');

    // 本会话自身独立绑定改绑到 Z（有效指纹变为 fp-session-Z）→ 弹出温和提醒
    const afterSelfRebind = detectProviderMismatch({
      hasHistory: true,
      currentProvider: { providerFp: 'fp-session-Z', providerHint: 'custom', label: 'Provider Z' },
      recordedSessionProvider: recordedX,
      sessionModel: 'claude-sonnet-4-6',
    });
    assert.equal(afterSelfRebind.mismatch, true, '独立绑定会话自身改绑为不同服务商须触发温和提醒');
    assert.equal(afterSelfRebind.reason, 'provider_switched');

    // 改绑回 X 或忽略 fp-session-Z → 自动消除
    const afterRevert = detectProviderMismatch({
      hasHistory: true,
      currentProvider: { providerFp: 'fp-session-X', providerHint: 'custom', label: 'Provider X' },
      recordedSessionProvider: recordedX,
      sessionModel: 'claude-sonnet-4-6',
    });
    assert.equal(afterRevert.mismatch, false);
    const afterDismiss = detectProviderMismatch({
      hasHistory: true,
      currentProvider: { providerFp: 'fp-session-Z', providerHint: 'custom', label: 'Provider Z' },
      recordedSessionProvider: recordedX,
      sessionModel: 'claude-sonnet-4-6',
      dismissedFp: 'fp-session-Z',
    });
    assert.equal(afterDismiss.mismatch, false);
  });

  // ── 维度 18（R2-重要1 + R2-建议2）：原型保留键拦截、缓存基于 serializable 刷新与自定义头安全过滤 ──
  await check('18. [R2-重要1/建议2] 拦截 __proto__/constructor/prototype 绑定 ID、持久化缓存不分裂与 x-goog-api-key/CRLF 头过滤', async () => {
    for (const badKey of ['__proto__', 'constructor', 'prototype']) {
      assert.equal(sessionProviders.validateSessionBindingId(badKey), false, `validateSessionBindingId 须拒绝 ${badKey}`);
      await assert.rejects(
        sessionProviders.getSessionProviderBinding(badKey),
        (e) => e?.status === 400 && e?.code === 'INVALID_PROVIDER_BINDING',
        `GET ${badKey} 须返 400 INVALID_PROVIDER_BINDING`,
      );
      await assert.rejects(
        sessionProviders.setSessionProviderBinding(badKey, { providerId: null }),
        (e) => e?.status === 400 && e?.code === 'INVALID_PROVIDER_BINDING',
        `PUT ${badKey} 须返 400 INVALID_PROVIDER_BINDING`,
      );
      await assert.rejects(
        sessionProviders.setSessionProviderBinding(badKey, { providerId: null, draft: true }),
        (e) => e?.status === 400 && e?.code === 'INVALID_PROVIDER_BINDING',
        `PUT draft ${badKey} 须返 400 INVALID_PROVIDER_BINDING`,
      );
    }

    const spSrc = fs.readFileSync(path.join(ROOT, 'server', 'services', 'session-providers.js'), 'utf8');
    assert.match(spSrc, /const stored = cloneStoreData\(serializable\);/, 'persistSessionProvidersStore 须基于已过滤的 serializable 克隆刷新缓存');

    // R2-建议2: registerIsolatedRoute 拦截 x-goog-api-key、控制字符（\r/\n/\0）与非法头名
    registry.resetProxyRouteRegistryForTest();
    const reg = registry.registerIsolatedRoute({
      protocol: 'gemini',
      boundPort: 8790,
      providerId: 'r2-hdr-test',
      providerFp: 'fp-r2-hdr',
      upstream: { baseURL: 'http://127.0.0.1:19997', authToken: 'sk-r2-hdr-secret' },
      customHeaders: {
        'X-Goog-Api-Key': 'should-drop-google-key',
        Authorization: 'Bearer should-drop',
        'X-Api-Key': 'should-drop-api-key',
        Host: 'evil.example',
        'Content-Length': '999',
        'Transfer-Encoding': 'chunked',
        Connection: 'keep-alive',
        'X-Bad-CRLF-Val': 'ok\r\nX-Injected: 1',
        'X-Bad-NUL-Val': 'ok\0bad',
        'X-Bad\r\nName': 'val',
        'Bad Name With Space': 'val',
        'X-Custom-Safe': 'safe-value-123',
      },
      kind: 'session',
      sessionId: 'sid-r2-hdr',
    });
    assert.equal(reg.ok, true);
    const savedHeaders = reg.entry.customHeaders;
    assert.deepEqual(savedHeaders, { 'x-custom-safe': 'safe-value-123' }, '仅允许合法安全自定义头，须拦截 x-goog-api-key 及控制字符');
    registry.revokeRouteById(reg.routeId);
  });

  // ── 维度 19（R2-重要2）：PUT /api/auto-audit/model 吊销联动与 modelWindows 探测缓存不误触发 409 ──
  await check('19. [R2-重要2] PUT /api/auto-audit/model 触发变更吊销，modelWindows 探测缓存不误使既有绑定失效', async () => {
    const settingsSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'settings.js'), 'utf8');
    const auditIdx = settingsSrc.indexOf("router.put('/auto-audit/model'");
    const writeIdx = settingsSrc.indexOf('await writeProviderOverridesAtomic(map);', auditIdx);
    const notifyIdx = settingsSrc.indexOf('notifyCustomProviderChanged(providerId);', writeIdx);
    const rerunIdx = settingsSrc.indexOf('const r = await rerunSwitchIfActive(providerId);', writeIdx);
    assert.ok(auditIdx > 0 && writeIdx > auditIdx && notifyIdx > writeIdx && notifyIdx < rerunIdx, 'PUT /api/auto-audit/model 写盘后须同步调用 notifyCustomProviderChanged(providerId)');

    const keyBuf = await sessionProviders.loadOrCreateProviderFpKey();
    const baseDesc = {
      source: 'custom',
      id: 'r2-snap-1',
      protocol: 'anthropic',
      normalizedBaseURL: 'http://127.0.0.1:19998',
      providerKind: 'anthropic',
      keyPoolStrategy: 'failover',
      allKeySlots: [{ key: 'sk-r2-snap-key', enabled: true }],
      models: ['m-a', 'm-b'],
      defaultModel: 'm-a',
      contextWindow: null,
      modelWindows: {},
      customHeaders: null,
      tierModels: { sonnet: 'm-a' },
    };
    const h0 = sessionProviders.computeDescriptorSnapshotHash(keyBuf, baseDesc);
    const hAfterProbe = sessionProviders.computeDescriptorSnapshotHash(keyBuf, {
      ...baseDesc,
      modelWindows: { 'm-a': 200000, 'm-b': 128000 },
    });
    assert.equal(hAfterProbe, h0, 'persistModelWindows 更新探测缓存不得改变 configSnapshotHash');

    const hAfterAuditChange = sessionProviders.computeDescriptorSnapshotHash(keyBuf, {
      ...baseDesc,
      tierModels: { sonnet: 'm-b' },
    });
    assert.notEqual(hAfterAuditChange, h0, '修改 tierModels.sonnet（自动审核模型）必变 configSnapshotHash');
  });

  // ── 维度 20（R2-重要3 + R2-建议1/3）：PUT 与旁路任务并发 TOCTOU 闭合、异步清理进程树与冷会话窗口透传 ──
  await check('20. [R2-重要3/建议1/3] PUT 两段短锁与 prepareIsolatedSideTaskEnv 严格互斥零 TOCTOU、旁路异步杀树与窗口透传', async () => {
    registry.resetProxyRouteRegistryForTest();
    sessionProviders.resetSessionProvidersMemoryStateForTest();
    const chatMod = await import('../../server/routes/chat.js');
    const guiDir = path.join(TEST_HOME, '.claude-gui');
    fs.mkdirSync(guiDir, { recursive: true });
    fs.writeFileSync(path.join(guiDir, 'custom-providers.json'), JSON.stringify([
      { id: 'r2-race-p1', name: 'R2 Race P1', type: 'anthropic', baseURL: 'http://127.0.0.1:19991', apiKey: 'sk-r2-1', models: ['m1'], defaultModel: 'm1' },
      { id: 'r2-race-p2', name: 'R2 Race P2', type: 'anthropic', baseURL: 'http://127.0.0.1:19992', apiKey: 'sk-r2-2', models: ['m2'], defaultModel: 'm2' },
    ], null, 2), 'utf8');
    sessionProviders.registerSessionSlotBridge({
      isSessionBusy: () => false,
      hasLiveOrIdleSlot: () => false,
      closeIdleSlotsForSession: () => {},
    });

    const sidRace = 'sid-r2-side-race';
    await sessionProviders.setSessionProviderBinding(sidRace, { providerId: 'r2-race-p1' });

    // 启动一次性旁路环境（其内部在 withSessionBindingLock 内解析并登记 beginSideTask 占位）
    // 同时并发触发 PUT 改绑 p2：旁路抢先进锁登记占位后，PUT 进第二段锁二次复核必返 409 SESSION_BUSY 且原绑定不变
    const sideEnv = await chatMod.prepareIsolatedSideTaskEnv({ sessionId: sidRace, model: 'm1', kind: 'btw' });
    try {
      assert.equal(sideEnv.mode, 'session');
      assert.equal(sideEnv.runtimeCtx.providerId, 'r2-race-p1');
      await assert.rejects(
        sessionProviders.setSessionProviderBinding(sidRace, { providerId: 'r2-race-p2' }),
        (e) => e?.status === 409 && e?.code === 'SESSION_BUSY',
        '旁路任务占位期间并发 PUT 改绑须在锁内复核拦截返 409 SESSION_BUSY',
      );
      const cur = await sessionProviders.getSessionProviderBinding(sidRace);
      assert.equal(cur.binding?.providerId, 'r2-race-p1', '被 409 拒绝后原绑定不得被覆盖');
    } finally {
      await sideEnv.cleanup();
    }

    // 旁路清理释放占位后，PUT 改绑立即成功
    const afterCleanupPut = await sessionProviders.setSessionProviderBinding(sidRace, { providerId: 'r2-race-p2' });
    assert.equal(afterCleanupPut.ok, true);
    assert.equal(afterCleanupPut.binding?.providerId, 'r2-race-p2');

    // 静态验证两段短锁结构、旁路异步杀进程树、与前端 useResolvedWindow 透传 sessionId/draftId
    const spSrc = fs.readFileSync(path.join(ROOT, 'server', 'services', 'session-providers.js'), 'utf8');
    assert.ok((spSrc.match(/assertNotBusy\(\);/g) || []).length >= 2, 'setSessionProviderBinding 须在锁外校验前后两段短锁均复核 assertNotBusy()');
    const chatSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'chat.js'), 'utf8');
    assert.match(chatSrc, /await withSessionBindingLock\(`session:\$\{sid\}`, async \(\) => \{/, 'prepareIsolatedSideTaskEnv 须在短临界区锁内解析并登记 beginSideTask');
    assert.ok((chatSrc.match(/killSideChildAsync\(proc\);/g) || []).length >= 5, 'btw 与 context 旁路 onRevoked/finish/abandon 均须采用异步 killSideChildAsync(proc)');
    const appSrc = fs.readFileSync(path.join(ROOT, 'client', 'src', 'App.jsx'), 'utf8');
    assert.match(appSrc, /function useResolvedWindow\(model, \{ sessionId = null, draftId = null \} = \{\}\)/, 'useResolvedWindow 须支持透传 sessionId/draftId');
    assert.match(appSrc, /cgui:session-provider-refresh/, 'useResolvedWindow 须监听 cgui:session-provider-refresh 刷新窗口缓存');
  });

  // ── 维度 21（R3-重要1 + 建议 A/B/C）：expectedRevision 提前采样复核、旁路 spawn 前提前收口与 C0/hop-by-hop 头过滤 ──
  await check('21. [R3-重要1/建议A-C] expectedRevision 提前采样与 DNS 后复核、spawn 前吊销收口、C0/hop-by-hop 头过滤与锁外预评', async () => {
    const spSrc = fs.readFileSync(path.join(ROOT, 'server', 'services', 'session-providers.js'), 'utf8');
    const fnStart = spSrc.indexOf('export async function resolveSessionRuntimeContext');
    const sampleIdx = spSrc.indexOf('const expectedRevision = getProviderRevision(binding.providerId);', fnStart);
    const statCcIdx = spSrc.indexOf('const snap = await statCcSwitchDbSnapshot();', fnStart);
    const evalIdx = spSrc.indexOf('const evalRes = await evaluateExistingBinding(keyBuf, binding);', fnStart);
    const dnsIdx = spSrc.indexOf('const dnsRes = await verifyUpstreamDnsForBinding(evalRes.descriptor.urlInfo);', fnStart);
    const recheckIdx = spSrc.indexOf('if (getProviderRevision(binding.providerId) !== expectedRevision)', fnStart);
    assert.ok(sampleIdx > fnStart && sampleIdx < statCcIdx && statCcIdx < evalIdx, 'expectedRevision 须在异步 WAL/评估之前提前采样');
    assert.ok(recheckIdx > dnsIdx, 'expectedRevision 须在异步 DNS 复核之后返回前二次核验');

    // 行为测试：并发解析 cc-switch 绑定期间异步推进 providerRevision，须抛 409 SESSION_PROVIDER_UNAVAILABLE 并同步吊销旧路由
    registry.resetProxyRouteRegistryForTest();
    sessionProviders.resetSessionProvidersMemoryStateForTest();
    const ccDir = path.join(TEST_HOME, '.cc-switch');
    fs.mkdirSync(ccDir, { recursive: true });
    const ccDbPath = path.join(ccDir, 'cc-switch.db');
    const db = new DatabaseSync(ccDbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        app_type TEXT,
        name TEXT,
        category TEXT,
        sort_index INTEGER DEFAULT 0,
        settings_config TEXT,
        is_current INTEGER DEFAULT 0
      );
      DELETE FROM providers;
    `);
    db.prepare('INSERT INTO providers (id, app_type, name, category, sort_index, settings_config, is_current) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('cc-r3-rev', 'claude', 'CC R3 Rev', 'third_party', 1, JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:19996', ANTHROPIC_AUTH_TOKEN: 'sk-cc-r3-rev-1', ANTHROPIC_MODEL: 'm-cc-r3' },
      }), 0);
    db.close();
    sessionProviders.registerSessionSlotBridge({
      isSessionBusy: () => false,
      hasLiveOrIdleSlot: () => false,
      closeIdleSlotsForSession: () => {},
    });
    const bindRes = await sessionProviders.setSessionProviderBinding('sid-r3-rev', { providerId: 'cc-r3-rev' });
    assert.equal(bindRes.ok, true);
    const rtBefore = registry.registerIsolatedRoute({
      protocol: 'anthropic',
      boundPort: 8789,
      providerId: 'cc-r3-rev',
      providerFp: bindRes.binding.providerFp,
      upstream: { baseURL: 'http://127.0.0.1:19996', authToken: 'sk-cc-r3-rev-1' },
      kind: 'session',
      sessionId: 'sid-r3-rev',
    });
    assert.equal(rtBefore.ok, true);
    // 清掉内存缓存以强制触发异步 sqlite3 子进程读取，期间同步推进 revision 模拟并发改密/删服务商
    sessionProviders.resetSessionProvidersMemoryStateForTest();
    const resolvePromise = sessionProviders.resolveSessionRuntimeContext({ sessionId: 'sid-r3-rev' });
    // 紧接着推进 revision（在 sqlite3 子进程返回前执行）
    setTimeout(() => { registry.bumpProviderRevision('cc-r3-rev'); }, 2);
    await assert.rejects(
      resolvePromise,
      (e) => e?.status === 409 && e?.code === 'SESSION_PROVIDER_UNAVAILABLE',
      '异步校验期间 providerRevision 变化须抛 409 SESSION_PROVIDER_UNAVAILABLE',
    );
    assert.equal(registry.getRouteById(rtBefore.routeId), null, 'revision 漂移拒绝时须同步吊销既有隔离路由');

    // 建议-B: C0 控制字符（保留 HTAB 0x09）与 hop-by-hop / content-type 头拦截
    const regB = registry.registerIsolatedRoute({
      protocol: 'anthropic',
      boundPort: 8789,
      providerId: 'r3-hdr-b',
      providerFp: 'fp-r3-b',
      upstream: { baseURL: 'http://127.0.0.1:19997', authToken: 'sk-r3-b-secret' },
      customHeaders: {
        'Proxy-Authorization': 'Basic abc',
        TE: 'trailers',
        Upgrade: 'h2c',
        'Keep-Alive': 'timeout=5',
        'Content-Type': 'text/plain',
        'X-Ctrl-C0': 'bad\x01val',
        'X-Ctrl-VT': 'bad\x0bval',
        'X-Ctrl-DEL': 'bad\x7fval',
        'X-Valid-Tab': 'ok\twith-tab',
      },
      kind: 'session',
      sessionId: 'sid-r3-hdr-b',
    });
    assert.equal(regB.ok, true);
    assert.deepEqual(regB.entry.customHeaders, { 'x-valid-tab': 'ok\twith-tab' }, '须拦截 C0/DEL/hop-by-hop/content-type 并保留合法 HTAB');
    registry.revokeRouteById(regB.routeId);

    // 建议-A & 建议-C 静态校验
    const chatSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'chat.js'), 'utf8');
    assert.match(chatSrc, /if \(btwRevoked \|\| btwSideEnv\.isRevoked\(\)\) \{/, '建议-A: /chat/btw spawn 前须检查吊销态提前返 409');
    assert.match(chatSrc, /if \(ctxRevoked \|\| ctxSideEnv\.isRevoked\(\)\) \{/, '建议-A: /context spawn 前须检查吊销态提前返 409');
    const writeLockStart = spSrc.indexOf('const writeResult = await withStoreWriteLock(async () => {');
    const writeLockEnd = spSrc.indexOf('if (writeResult.kind === \'global\') {', writeLockStart);
    assert.ok(writeLockStart > 0 && writeLockEnd > writeLockStart, '建议-C: setSessionProviderBinding 须将预评与全局态查询移出 withStoreWriteLock');
    const writeLockBody = spSrc.slice(writeLockStart, writeLockEnd);
    assert.doesNotMatch(writeLockBody, /evaluateExistingBinding\(/, '建议-C: withStoreWriteLock 内不得调用 evaluateExistingBinding');
    assert.doesNotMatch(writeLockBody, /resolveGlobalEffectiveState\(/, '建议-C: withStoreWriteLock 内不得调用 resolveGlobalEffectiveState');
  });

  // ── 维度 22（R3-重要2 + R3-重要3）：compact-segment 异步杀进程树与前端窗口缓存严格按会话键隔离 ──
  await check('22. [R3-重要2/重要3] compact-segment finish 改用 killTreeByPidAsync 且前端窗口缓存与 winSource 零跨会话裸键串读', async () => {
    const histSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'session-history.js'), 'utf8');
    const compactStart = histSrc.indexOf('async function generateSegmentSummary');
    const compactEnd = histSrc.indexOf('// ── 预览', compactStart);
    assert.ok(compactStart > 0 && compactEnd > compactStart);
    const compactBody = histSrc.slice(compactStart, compactEnd);
    assert.doesNotMatch(compactBody, /proc\.kill\(['"]SIGKILL['"]\)/, 'compact-segment 不得残留同步裸 proc.kill("SIGKILL")');
    assert.ok((compactBody.match(/killTreeByPidAsync\(proc\.pid\)/g) || []).length >= 2, 'compact-segment onRevoked 与 finish 均须调用 killTreeByPidAsync(proc.pid)');

    const appSrc = fs.readFileSync(path.join(ROOT, 'client', 'src', 'App.jsx'), 'utf8');
    assert.match(appSrc, /function makeResolvedWindowKey\(model, \{ sessionId = null, draftId = null \} = \{\}\)/, 'App.jsx 须统一经 makeResolvedWindowKey 构造会话隔离窗口键');
    const hookStart = appSrc.indexOf('function useResolvedWindow(');
    const hookEnd = appSrc.indexOf('// nativeContextWindow', hookStart);
    assert.ok(hookStart > 0 && hookEnd > hookStart);
    const hookBody = appSrc.slice(hookStart, hookEnd);
    assert.doesNotMatch(hookBody, /resolvedWindowMeta\.get\(model\)/, 'useResolvedWindow 严禁回落串读裸 resolvedWindowMeta.get(model)');
    assert.doesNotMatch(hookBody, /resolvedWindowCache\.has\(model\)/, 'useResolvedWindow 严禁回落串读裸 resolvedWindowCache.has(model)');
    assert.match(hookBody, /det\.cacheKey === cacheKey/, 'cgui:model-window-cli 监听须按 cacheKey 精确匹配');
    assert.match(hookBody, /setWin\(undefined\);/, 'cacheKey 切换且缓存未命中时须立即清空旧分母');

    // system/context_window 与 result.modelUsage 均写 wkKey 并带 cacheKey 广播
    assert.ok((appSrc.match(/const wkKey = makeResolvedWindowKey\(wk, winScope\);/g) || []).length >= 2, 'context_window 与 modelUsage 均须按 makeResolvedWindowKey 写缓存');
    assert.ok((appSrc.match(/detail: \{ model: wk, cacheKey: wkKey,/g) || []).length >= 2, 'cgui:model-window-cli 事件须携带 cacheKey');

    // winSource 须按本会话 winCacheKey 读取，不得裸读 resolvedWindowMeta.get(currentModel)
    assert.match(appSrc, /const winCacheKey = makeResolvedWindowKey\(currentModel,/, 'winSource 须经 makeResolvedWindowKey 构造会话键');
    assert.match(appSrc, /resolvedWindowMeta\.get\(winCacheKey\)/, 'winSource 须按 winCacheKey 读取元数据');
    assert.doesNotMatch(appSrc, /winSourceLabel\(currentModel \? resolvedWindowMeta\.get\(currentModel\)/, 'winSource 严禁裸读 resolvedWindowMeta.get(currentModel)');
  });

  // ── 维度 23（W-B9）：Windows 非 NTFS 卷硬链返回 EINVAL 时安全回退 wx 写入 32 字节密钥 ──
  await check('23. [W-B9] loadOrCreateProviderFpKey 硬链抛 EINVAL 时回退 wx 单写并产出合法 32 字节密钥', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r376-fp-einval-'));
    try {
      const keyPath = path.join(tmpDir, 'provider-fp.key');
      let linkCalls = 0;
      const k1 = await sessionProviders.loadOrCreateProviderFpKey({
        keyPath,
        linkImpl: async () => {
          linkCalls += 1;
          const err = new Error('EINVAL: invalid argument, link');
          err.code = 'EINVAL';
          throw err;
        },
      });
      assert.equal(linkCalls, 1, '应先尝试硬链原子创建');
      assert.equal(Buffer.isBuffer(k1), true);
      assert.equal(k1.length, 32, '回退 wx 写入后须返回合法 32 字节密钥');
      const diskBytes = fs.readFileSync(keyPath);
      assert.equal(diskBytes.length, 32);
      assert.equal(Buffer.compare(k1, diskBytes), 0, '落盘字节须与返回密钥一致');
      const k2 = await sessionProviders.loadOrCreateProviderFpKey({ keyPath });
      assert.equal(Buffer.compare(k1, k2), 0, '再次读取须稳定返回同一 32 字节密钥');
      const leftovers = fs.readdirSync(tmpDir).filter((n) => n.startsWith('.provider-fp.key.'));
      assert.deepEqual(leftovers, [], '回退写入后不得残留临时文件');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ── 维度 24（G-15 / W-A12）：cc-switch.db 存在但 sqlite3 缺失时透传结构化根因并保持 409 SESSION_PROVIDER_UNAVAILABLE ──
  await check('24. [G-15/W-A12] readCcSwitchRowsNonBlocking 区分 sqlite3 ENOENT 与读错误，上游透出明确原因且维持 409 SESSION_PROVIDER_UNAVAILABLE', async () => {
    sessionProviders.resetSessionProvidersMemoryStateForTest();
    const ccDir = path.join(TEST_HOME, '.cc-switch');
    fs.mkdirSync(ccDir, { recursive: true });
    const ccDbPath = path.join(ccDir, 'cc-switch.db');
    const db = new DatabaseSync(ccDbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        app_type TEXT,
        name TEXT,
        category TEXT,
        sort_index INTEGER DEFAULT 0,
        settings_config TEXT,
        is_current INTEGER DEFAULT 0
      );
      DELETE FROM providers;
    `);
    db.prepare('INSERT INTO providers (id, app_type, name, category, sort_index, settings_config, is_current) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('cc-w24-p1', 'claude', 'CC W24', 'third_party', 1, JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:19996', ANTHROPIC_AUTH_TOKEN: 'sk-cc-w24-1', ANTHROPIC_MODEL: 'm-cc-w24' },
      }), 0);
    db.close();

    // 确保无 cc-switch-imported 标记，先在正常环境绑定一条已存在的 cc-switch 会话
    const importedFlag = path.join(TEST_HOME, '.claude-gui', '.cc-switch-imported');
    fs.rmSync(importedFlag, { force: true });
    const guiDir = path.join(TEST_HOME, '.claude-gui');
    fs.mkdirSync(guiDir, { recursive: true });
    fs.writeFileSync(path.join(guiDir, 'custom-providers.json'), '[]', 'utf8');
    sessionProviders.registerSessionSlotBridge({
      isSessionBusy: () => false,
      hasLiveOrIdleSlot: () => false,
      closeIdleSlotsForSession: () => {},
    });

    const boundSid = 'sid-w24-cc-bound';
    const bindOk = await sessionProviders.setSessionProviderBinding(boundSid, { providerId: 'cc-w24-p1' });
    assert.equal(bindOk.ok, true);

    // 1) 注入 ENOENT 验证 readCcSwitchRowsNonBlocking 立即返回 sqlite3_missing（不误归 read_error，不重试）
    sessionProviders.resetSessionProvidersMemoryStateForTest();
    let enoentCalls = 0;
    const resMissing = await sessionProviders.readCcSwitchRowsNonBlocking(ccDbPath, {
      execFileImpl: async () => {
        enoentCalls += 1;
        const err = new Error('spawn sqlite3 ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
    });
    assert.equal(enoentCalls, 1, 'ENOENT 应立即短路返回，不重复重试');
    assert.equal(resMissing.ok, false);
    assert.equal(resMissing.missing, false);
    assert.equal(resMissing.reason, 'sqlite3_missing');

    // 2) 注入锁超时/坏库错误验证归因 read_error
    let lockedCalls = 0;
    const resLocked = await sessionProviders.readCcSwitchRowsNonBlocking(ccDbPath, {
      execFileImpl: async () => {
        lockedCalls += 1;
        const err = new Error('database is locked');
        err.stderr = 'Error: database is locked';
        throw err;
      },
    });
    assert.equal(lockedCalls, 2, 'database is locked 须走原有一次重试');
    assert.equal(resLocked.ok, false);
    assert.equal(resLocked.missing, false);
    assert.equal(resLocked.reason, 'read_error');

    // 3) 真实无 sqlite3 PATH 下全链路复核：resolveProviderDescriptor / PUT / GET / resolveSessionRuntimeContext
    const emptyPathDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r376-nopath-'));
    const origPath = process.env.PATH;
    try {
      process.env.PATH = emptyPathDir;
      sessionProviders.resetSessionProvidersMemoryStateForTest();

      const descForced = await sessionProviders.resolveProviderDescriptor('cc-w24-p1', { forcedSource: 'cc-switch' });
      assert.equal(descForced.found, true);
      assert.equal(descForced.valid, false);
      assert.equal(descForced.reason, 'sqlite3_missing');
      assert.match(descForced.error, /sqlite3 命令不可用/);

      const descAuto = await sessionProviders.resolveProviderDescriptor('cc-w24-p1');
      assert.equal(descAuto.found, true);
      assert.equal(descAuto.valid, false);
      assert.equal(descAuto.reason, 'sqlite3_missing');
      assert.match(descAuto.error, /sqlite3 命令不可用/);

      // 新建绑定在 cc-switch.db 存在但 sqlite3 缺失时不误报 404 服务商不存在，而是返 409 SESSION_PROVIDER_UNAVAILABLE + 明确提示
      await assert.rejects(
        sessionProviders.setSessionProviderBinding('sid-w24-new-bind', { providerId: 'cc-w24-p1' }),
        (e) => e?.status === 409 && e?.code === 'SESSION_PROVIDER_UNAVAILABLE' && /sqlite3 命令不可用/.test(String(e?.message || '')),
      );

      // 已绑定复检（GET）与运行时上下文解析（POST /api/chat）均透出 sqlite3 命令不可用且保持 409 SESSION_PROVIDER_UNAVAILABLE
      const getRes = await sessionProviders.getSessionProviderBinding(boundSid);
      assert.equal(getRes.mode, 'session');
      assert.equal(getRes.effective.available, false);
      assert.match(String(getRes.effective.unavailableReason || ''), /sqlite3 命令不可用/);

      await assert.rejects(
        sessionProviders.resolveSessionRuntimeContext({ sessionId: boundSid }),
        (e) => e?.status === 409 && e?.code === 'SESSION_PROVIDER_UNAVAILABLE' && /sqlite3 命令不可用/.test(String(e?.message || '')),
      );
    } finally {
      process.env.PATH = origPath;
      fs.rmSync(emptyPathDir, { recursive: true, force: true });
      sessionProviders.resetSessionProvidersMemoryStateForTest();
    }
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
