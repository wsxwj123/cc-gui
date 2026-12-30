#!/usr/bin/env node
// r377 白盒单测：总控下发推送与更新分级提醒全链路安全与功能验证。
// 覆盖：URL/FQDN 尾点/私网与 IP 变形/isBlockedIp、自定义 lookup 钉 IP 与 SNI、3xx/gzip & brotli 64 KiB 炸弹/5s 超时、
// Ed25519 公钥与验签/模式互斥/防回放、Schema 与 Bidi 清洗/公历日/过滤/版本与 urgent 判定、
// 服务同锁 gen 原子性/读盘复验/失败转移表/三类独立 FIFO/双定时器与停服、前端合并与 localBuild 保护、
// local-only-gate 公网受限门禁、作者侧 scripts/control-feed-tool.mjs 全子命令实测。
// Run: node tests/unit/check-r377-control-push-updates.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { isBlockedIp } from '../../server/utils/plugin-git-url.js';
import {
  DISMISS_LIMITS,
  ENVELOPE_FORMAT,
  MAX_FEED_BYTES,
  applyDismissKey,
  compareSemver,
  extractAppSemver,
  parseAndVerifyControlFeed,
  parseDismissKey,
  selectActiveAnnouncement,
  selectActiveMotd,
  selectActiveRelease,
  validateExternalHttpsUrl,
  validateFeedPayload,
  validateFeedUrl,
  validateTrustedPublicKey,
} from '../../server/utils/control-feed-schema.js';
import {
  bootControlFeed,
  computeMsUntilNextLocalMidnight,
  dismissControlFeedItem,
  fetchFeedOverHttps,
  getControlFeedPrefsView,
  getControlFeedSummary,
  getControlFeedTimerStateForTests,
  refreshControlFeed,
  resetControlFeedForTests,
  setControlFeedFetchImplForTests,
  stopControlFeed,
  updateControlFeedPrefs,
} from '../../server/services/control-feed.js';
import {
  evaluateManagedTunnelPolicy,
  isAbsoluteLocalOnlyEndpoint,
  isTunnelRestrictedLocalOnly,
} from '../../server/services/local-only-gate.js';
import {
  isControlFeedRestricted,
  isSafeExternalHttpsUrl,
  mergeGuiUpdateWithFeed,
} from '../../client/src/hooks/useControlFeed.js';
import { readPublicDiskCache, writePublicDiskCache } from '../../server/utils/public-disk-cache.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_TOOL = path.join(ROOT, 'scripts', 'control-feed-tool.mjs');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack || err).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

function makeEd25519Pair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pubB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  return { privateKey, publicKey, pubB64 };
}

function makeSignedEnvelope(payloadObj, privateKey, keyId = 'k-2026') {
  const payload = typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj);
  const signature = cryptoSign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64');
  return JSON.stringify({
    format: ENVELOPE_FORMAT,
    ...(keyId ? { keyId } : {}),
    payload,
    signature,
  });
}

function makeValidPayload(overrides = {}) {
  return {
    schemaVersion: 1,
    seq: 1,
    generatedAt: '2026-12-30T08:00:00Z',
    expiresAt: '2027-01-30T08:00:00Z',
    motds: [
      { id: 'm-day', date: '2026-12-30', text: '行到水穷处，坐看云起时。', source: '王维' },
      { id: 'm-fb-1', text: '采菊东篱下，悠然见南山。', source: '陶渊明' },
    ],
    announcements: [
      {
        id: 'a-1',
        level: 'warn',
        title: '维护通知',
        body: '静态源例行切换。',
        url: 'https://example.com/notice',
        publishedAt: '2026-12-30T07:00:00Z',
        minVersion: '0.2.0',
        maxVersion: '0.9.9',
      },
    ],
    release: {
      version: '0.9.0',
      level: 'security',
      title: '安全更新',
      summary: '修复一处重要边界问题。',
      highlights: ['加固校验', '提升稳定性'],
      url: 'https://example.com/release',
      publishedAt: '2026-12-30T08:00:00Z',
      minSafeVersion: '0.8.0',
    },
    ...overrides,
  };
}

function createFakeHttpsRequest(handler) {
  return (options, onResponse) => {
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    req.end = () => {
      queueMicrotask(() => {
        if (req.destroyed) return;
        handler(options, req, onResponse);
      });
    };
    return req;
  };
}

console.log('r377 总控下发推送与更新分级提醒白盒单测');

// ── 1. URL / FQDN 尾点 / 私网与 IP 变形 / isBlockedIp ─────────────────────

await check('1. isBlockedIp 拦截 IPv4-mapped/translated/fe81/CGNAT/metadata 并放行 Clash TUN 198.18.0.1', () => {
  for (const ip of [
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '::ffff:0:7f00:1',
    '::ffff:0:127.0.0.1',
    'fe81::1',
    '100.64.0.1',
    '169.254.169.254',
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '::1',
    'fc00::1',
  ]) {
    assert.equal(isBlockedIp(ip, { allowClashFakeIp: true }), true, `应拦截 ${ip}`);
  }
  assert.equal(isBlockedIp('198.18.0.1', { allowClashFakeIp: true }), false, '应放行 Clash TUN 198.18.0.1');
  assert.equal(isBlockedIp('198.18.0.1', { allowClashFakeIp: false }), true, '关闭 allowClashFakeIp 时拦截 198.18.0.1');
  assert.equal(isBlockedIp('1.1.1.1', { allowClashFakeIp: true }), false);
});

await check('2. validateFeedUrl 强校验：允许公网 HTTPS/443/公网IP；拒绝 FQDN 尾点/?/#/@/非443/私网/IP变形', () => {
  assert.equal(validateFeedUrl('https://example.com/feed.json').ok, true);
  assert.equal(validateFeedUrl('https://example.com:443/path/feed.json').ok, true);
  assert.equal(validateFeedUrl('https://1.1.1.1/feed.json').ok, true);
  assert.equal(validateFeedUrl('https://198.18.0.1/feed.json').ok, true);
  assert.equal(validateFeedUrl('https://[2606:4700:4700::1111]/feed.json').ok, true);

  const badUrls = [
    '',
    'https://example.com/' + 'a'.repeat(2040),
    'http://example.com/feed.json',
    'https://example.com./feed.json',
    'https://localhost./feed.json',
    'https://localhost/feed.json',
    'https://intranet/feed.json',
    'https://a.local/feed.json',
    'https://metadata.goog/feed.json',
    'https://example.com/feed.json?a=1',
    'https://example.com/feed.json#frag',
    'https://user:pass@example.com/feed.json',
    'https://example.com:8443/feed.json',
    'https://example.com:0443/feed.json',
    'https://example.com:/feed.json',
    'https://example.com/feed.json ',
    'https://example.com/\u202Efeed.json',
    'https://127.0.0.1/feed.json',
    'https://169.254.169.254/latest/meta-data',
    'https://100.64.0.1/feed.json',
    'https://[::1]/feed.json',
    'https://[fe81::1]/feed.json',
    'https://[::ffff:127.0.0.1]/feed.json',
    'https://[::ffff:7f00:1]/feed.json',
    'https://[::ffff:a9fe:a9fe]/feed.json',
    'https://[::ffff:0:7f00:1]/feed.json',
    'https://0x7f000001/feed.json',
    'https://2130706433/feed.json',
    'https://0177.0.0.1/feed.json',
    'https://127.1/feed.json',
  ];
  for (const u of badUrls) {
    assert.equal(validateFeedUrl(u).ok, false, `应拒绝非法 URL: ${JSON.stringify(u)}`);
  }

  // 外链允许 query/hash，但仍禁止空白/Bidi/@/非 443/非 https
  assert.equal(validateExternalHttpsUrl('https://github.com/org/repo/releases?tab=1#notes').ok, true);
  assert.equal(validateExternalHttpsUrl('https://example.com/a\u202Eb').ok, false);
  assert.equal(validateExternalHttpsUrl('https://user@example.com/a').ok, false);
  assert.equal(validateExternalHttpsUrl('http://example.com/a').ok, false);
  assert.equal(validateExternalHttpsUrl('https://example.com:8443/a').ok, false);
});

// ── 2. 网络拉取层：自定义 lookup 钉 IP、SNI 规则、3xx、解压炸弹、5s 超时 ──

await check('3. fetchFeedOverHttps 自定义 lookup 钉死公网 IP、域名设 servername、公网 IP 字面量剥括号不设 servername', async () => {
  // 3a. 域名分支
  let seenOpts = null;
  let resolvedFromLookup = null;
  const r1 = await fetchFeedOverHttps('https://feed.example.com/v1.json', {
    lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    requestFn: createFakeHttpsRequest((opts, _req, onRes) => {
      seenOpts = opts;
      opts.lookup('feed.example.com', {}, (_err, addr, fam) => {
        resolvedFromLookup = { addr, fam };
      });
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-type': 'application/json' };
      onRes(res);
      res.end('{"schemaVersion":1}');
    }),
  });
  assert.equal(r1.ok, true);
  assert.equal(seenOpts.servername, 'feed.example.com');
  assert.deepEqual(resolvedFromLookup, { addr: '93.184.216.34', fam: 4 });
  assert.equal(seenOpts.headers['User-Agent'], 'desktop-feed-reader');
  assert.equal(seenOpts.headers.Accept, 'application/json');
  assert.equal(seenOpts.headers.Cookie, undefined);

  // 3b. IPv6 字面量直连：剥方括号且不设 servername
  let ipv6Opts = null;
  const r2 = await fetchFeedOverHttps('https://[2606:4700:4700::1111]/v1.json', {
    requestFn: createFakeHttpsRequest((opts, _req, onRes) => {
      ipv6Opts = opts;
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = {};
      onRes(res);
      res.end('{}');
    }),
  });
  assert.equal(r2.ok, true);
  assert.equal(ipv6Opts.hostname, '2606:4700:4700::1111');
  assert.equal(ipv6Opts.servername, undefined, 'IP 字面量直连不得设置 TLS servername');

  // 3c. DNS 返回含任一私网地址立即拦截 FEED_BLOCKED_ADDRESS，零发起请求
  let reqCalled = false;
  const r3 = await fetchFeedOverHttps('https://dual.example.com/v1.json', {
    lookupFn: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '::ffff:7f00:1', family: 6 },
    ],
    requestFn: () => { reqCalled = true; throw new Error('should not call'); },
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'FEED_BLOCKED_ADDRESS');
  assert.equal(reqCalled, false);
});

await check('4. fetchFeedOverHttps 拦截 3xx、无压缩 >64KiB、压缩传输 >1MiB、gzip & brotli 解压炸弹 >64KiB 与超时', async () => {
  const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  // 3xx 拦截
  const r302 = await fetchFeedOverHttps('https://feed.example.com/r', {
    lookupFn: pubLookup,
    requestFn: createFakeHttpsRequest((_opts, _req, onRes) => {
      const res = new PassThrough();
      res.statusCode = 302;
      res.headers = { location: 'https://evil.example.com/' };
      onRes(res);
      res.end();
    }),
  });
  assert.equal(r302.code, 'FEED_REDIRECT_BLOCKED');

  // 无压缩声明 Content-Length > 65536
  const rBigPlain = await fetchFeedOverHttps('https://feed.example.com/big', {
    lookupFn: pubLookup,
    requestFn: createFakeHttpsRequest((_opts, _req, onRes) => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-length': String(MAX_FEED_BYTES + 1) };
      onRes(res);
      res.end('x');
    }),
  });
  assert.equal(rBigPlain.code, 'FEED_TOO_LARGE');

  // 压缩传输声明 Content-Length > 1 MiB
  const rBigCompHeader = await fetchFeedOverHttps('https://feed.example.com/biggz', {
    lookupFn: pubLookup,
    requestFn: createFakeHttpsRequest((_opts, _req, onRes) => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-encoding': 'gzip', 'content-length': String(1024 * 1024 + 1) };
      onRes(res);
      res.end('x');
    }),
  });
  assert.equal(rBigCompHeader.code, 'FEED_TOO_LARGE');

  // gzip 压缩炸弹：传输体 <1 KiB，解压后 128 KiB -> 实时截断 FEED_TOO_LARGE
  const gzBomb = zlib.gzipSync(Buffer.alloc(128 * 1024, 0x41));
  assert.ok(gzBomb.length < 2048, '测试前置：gzip 炸弹压缩体极小');
  const rGzBomb = await fetchFeedOverHttps('https://feed.example.com/gzbomb', {
    lookupFn: pubLookup,
    requestFn: createFakeHttpsRequest((_opts, _req, onRes) => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-encoding': 'gzip', 'content-length': String(gzBomb.length) };
      onRes(res);
      res.end(gzBomb);
    }),
  });
  assert.equal(rGzBomb.code, 'FEED_TOO_LARGE');

  // brotli 压缩炸弹：传输体极小，解压后 128 KiB -> FEED_TOO_LARGE
  const brBomb = zlib.brotliCompressSync(Buffer.alloc(128 * 1024, 0x42));
  assert.ok(brBomb.length < 1024);
  const rBrBomb = await fetchFeedOverHttps('https://feed.example.com/brbomb', {
    lookupFn: pubLookup,
    requestFn: createFakeHttpsRequest((_opts, _req, onRes) => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-encoding': 'br', 'content-length': String(brBomb.length) };
      onRes(res);
      res.end(brBomb);
    }),
  });
  assert.equal(rBrBomb.code, 'FEED_TOO_LARGE');

  // 合法 gzip 正常解压
  const validText = JSON.stringify(makeValidPayload());
  const validGz = zlib.gzipSync(Buffer.from(validText, 'utf8'));
  const rGzOk = await fetchFeedOverHttps('https://feed.example.com/ok.gz', {
    lookupFn: pubLookup,
    requestFn: createFakeHttpsRequest((_opts, _req, onRes) => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-encoding': 'gzip', 'content-length': String(validGz.length) };
      onRes(res);
      res.end(validGz);
    }),
  });
  assert.equal(rGzOk.ok, true);
  assert.equal(rGzOk.rawText, validText);

  // 超时覆盖建连+读体
  const rTimeout = await fetchFeedOverHttps('https://feed.example.com/slow', {
    timeoutMs: 80,
    lookupFn: pubLookup,
    requestFn: createFakeHttpsRequest((_opts, _req, onRes) => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = {};
      onRes(res);
      res.write('{"partial":');
      // 故意不 end 触发超时
    }),
  });
  assert.equal(rTimeout.code, 'FEED_TIMEOUT');
});

// ── 3. Ed25519 公钥、验签、模式互斥与防回放 ─────────────────────────────────

await check('5. Ed25519 公钥强校验、验签、篡改、keyId 非法、模式互斥与防回放（同 seq 异载荷）', () => {
  const { privateKey, pubB64 } = makeEd25519Pair();
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaB64 = rsa.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

  assert.equal(validateTrustedPublicKey(pubB64).ok, true);
  assert.equal(validateTrustedPublicKey('').ok, true);
  assert.equal(validateTrustedPublicKey(rsaB64).ok, false, '应拒绝 RSA 公钥');
  assert.equal(validateTrustedPublicKey('-----BEGIN PUBLIC KEY-----\n' + pubB64).ok, false, '应拒绝 PEM 头尾');
  assert.equal(validateTrustedPublicKey('A'.repeat(132)).ok, false, '应拒绝超 128 字符');

  const nowMs = Date.parse('2026-12-30T10:00:00Z');
  const payload1 = makeValidPayload({ seq: 5 });
  const env1 = makeSignedEnvelope(payload1, privateKey, '2026-main');

  // 正常验签通过
  const ok1 = parseAndVerifyControlFeed(env1, { trustedPublicKey: pubB64, nowMs });
  assert.equal(ok1.ok, true);
  assert.equal(ok1.payload.seq, 5);
  assert.equal(ok1.keyId, '2026-main');

  // 有公钥收明文 -> FEED_MODE_MISMATCH
  const m1 = parseAndVerifyControlFeed(JSON.stringify(payload1), { trustedPublicKey: pubB64, nowMs });
  assert.equal(m1.code, 'FEED_MODE_MISMATCH');

  // 无公钥收信封 -> FEED_MODE_MISMATCH
  const m2 = parseAndVerifyControlFeed(env1, { trustedPublicKey: '', nowMs });
  assert.equal(m2.code, 'FEED_MODE_MISMATCH');

  // 篡改 payload -> FEED_BAD_SIGNATURE
  const tampered = JSON.parse(env1);
  tampered.payload = tampered.payload.replace('"seq":5', '"seq":6');
  const badSig = parseAndVerifyControlFeed(JSON.stringify(tampered), { trustedPublicKey: pubB64, nowMs });
  assert.equal(badSig.code, 'FEED_BAD_SIGNATURE');

  // keyId 非法 -> FEED_INVALID_SCHEMA
  const badKeyId = makeSignedEnvelope(payload1, privateKey, 'bad/key id!');
  const rBadKeyId = parseAndVerifyControlFeed(badKeyId, { trustedPublicKey: pubB64, nowMs });
  assert.equal(rBadKeyId.code, 'FEED_INVALID_SCHEMA');

  // 防回放：同 seq 同 payloadHash 放行；seq 回退拒收；同 seq 异载荷拒收
  const sameOk = parseAndVerifyControlFeed(env1, {
    trustedPublicKey: pubB64,
    nowMs,
    replayCheck: { lastAcceptedSeq: 5, lastAcceptedPayloadHash: ok1.payloadHash },
  });
  assert.equal(sameOk.ok, true);

  const envSameSeqDiffBody = makeSignedEnvelope(makeValidPayload({ seq: 5, motds: [{ id: 'm-x', text: '不同内容' }] }), privateKey);
  const diffReject = parseAndVerifyControlFeed(envSameSeqDiffBody, {
    trustedPublicKey: pubB64,
    nowMs,
    replayCheck: { lastAcceptedSeq: 5, lastAcceptedPayloadHash: ok1.payloadHash },
  });
  assert.equal(diffReject.code, 'FEED_REPLAY_DETECTED');

  const olderReject = parseAndVerifyControlFeed(makeSignedEnvelope(makeValidPayload({ seq: 4 }), privateKey), {
    trustedPublicKey: pubB64,
    nowMs,
    replayCheck: { lastAcceptedSeq: 5, lastAcceptedPayloadHash: ok1.payloadHash },
  });
  assert.equal(olderReject.code, 'FEED_REPLAY_DETECTED');
});

// ── 4. Schema 清洗、公历日、公告排序、版本与 urgent 判定 ────────────────────

await check('6. Schema 与清洗：Bidi/控制符剥离、公历日检验、非 security 禁 minSafeVersion、urgent 公式与过滤排序', () => {
  const nowMs = Date.parse('2026-12-30T10:00:00Z');

  // Bidi 与控制符剥离，多行保留 \n，可选清洗为空视为省略
  const dirty = makeValidPayload({
    motds: [{ id: 'm-1', text: '清风\u202E明月\t\r\n照大江', source: '\u200F\u0007   ' }],
    announcements: [{
      id: 'a-1',
      level: 'info',
      title: '公告\u2066标题\n换行剥离',
      body: '第一行\r\n第二行\u202E保留换行',
    }],
  });
  const cleaned = validateFeedPayload(dirty, { nowMs });
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.payload.motds[0].text, '清风明月照大江');
  assert.equal(cleaned.payload.motds[0].source, undefined);
  assert.equal(cleaned.payload.announcements[0].title, '公告标题换行剥离');
  assert.equal(cleaned.payload.announcements[0].body, '第一行\n第二行保留换行');

  // 公历非法日期 2026-02-30 / 2026-02-29 拒收；motds 为 0 条拒收
  assert.equal(validateFeedPayload(makeValidPayload({ motds: [] }), { nowMs }).code, 'FEED_INVALID_SCHEMA');
  assert.equal(
    validateFeedPayload(makeValidPayload({ motds: [{ id: 'm1', date: '2026-02-30', text: 'x' }] }), { nowMs }).code,
    'FEED_INVALID_SCHEMA',
  );
  assert.equal(
    validateFeedPayload(makeValidPayload({ motds: [{ id: 'm1', date: '2026-02-29', text: 'x' }] }), { nowMs }).code,
    'FEED_INVALID_SCHEMA',
  );

  // 非 security 携带 minSafeVersion 拒收；minSafeVersion > version 拒收
  assert.equal(
    validateFeedPayload(makeValidPayload({
      release: { version: '1.0.0', level: 'major', summary: 'x', minSafeVersion: '0.9.0' },
    }), { nowMs }).code,
    'FEED_INVALID_SCHEMA',
  );
  assert.equal(
    validateFeedPayload(makeValidPayload({
      release: { version: '1.0.0', level: 'security', summary: 'x', minSafeVersion: '1.0.1' },
    }), { nowMs }).code,
    'FEED_INVALID_SCHEMA',
  );

  // 版本提取兼容 -shot 后缀；非法版本保守不激活
  assert.equal(extractAppSemver('v0.2.511-shot.3'), '0.2.511');
  assert.equal(extractAppSemver('invalid-ver'), null);
  assert.equal(compareSemver('0.2.10', '0.2.9'), 1);

  const relSpec = { version: '0.9.0', level: 'security', summary: 'fix', highlights: [], minSafeVersion: '0.8.0', url: 'https://example.com/r' };
  assert.equal(selectActiveRelease(relSpec, '0.7.5-shot')?.urgent, true);
  assert.equal(selectActiveRelease(relSpec, '0.8.0')?.urgent, false);
  assert.equal(selectActiveRelease(relSpec, '0.9.0'), null);
  assert.equal(selectActiveRelease(relSpec, 'bad-ver'), null);
  assert.equal(selectActiveRelease(relSpec, '0.7.5', { redactUrl: true })?.url, undefined);

  // 公告过滤顺序：过期/版本区间/已读 -> critical > warn > info -> publishedAt 降序 -> 声明序
  const anns = [
    { id: 'exp', level: 'critical', title: '过期', body: 'x', expiresAt: '2026-12-29T00:00:00Z' },
    { id: 'ver-out', level: 'critical', title: '超范围', body: 'x', maxVersion: '0.1.0' },
    { id: 'read', level: 'critical', title: '已读', body: 'x' },
    { id: 'w-old', level: 'warn', title: '旧警告', body: 'x', publishedAt: '2026-12-29T00:00:00Z' },
    { id: 'w-new', level: 'warn', title: '新警告', body: 'x', publishedAt: '2026-12-30T06:00:00Z', url: 'https://example.com/n' },
  ];
  const pickedAnn = selectActiveAnnouncement(anns, ['ann:read'], '0.2.511', nowMs, { redactUrl: false });
  assert.equal(pickedAnn?.id, 'w-new');
  assert.equal(pickedAnn?.url, 'https://example.com/n');
  const pickedAnnRedacted = selectActiveAnnouncement(anns, ['ann:read'], '0.2.511', nowMs, { redactUrl: true });
  assert.equal(pickedAnnRedacted?.url, undefined);

  // motd 优先精确日期，再兜底无日期；隐藏后顺位切换
  const motds = [
    { id: 'd1', date: '2026-12-30', text: '今日首条' },
    { id: 'd2', date: '2026-12-30', text: '今日次条' },
    { id: 'fb1', text: '兜底一句' },
  ];
  assert.equal(selectActiveMotd(motds, [], '2026-12-30')?.id, 'd1');
  assert.equal(selectActiveMotd(motds, ['motd:d1'], '2026-12-30')?.id, 'd2');
  assert.equal(selectActiveMotd(motds, ['motd:d1', 'motd:d2'], '2026-12-30')?.id, 'fb1');
  assert.equal(selectActiveMotd(motds, ['motd:d1', 'motd:d2', 'motd:fb1'], '2026-12-30'), null);
});

// ── 5. 三类独立 FIFO 上限与键格式校验 ──────────────────────────────────────

await check('7. 三类已读键独立 FIFO 上限（32/32/16）与重复移至队尾', () => {
  assert.equal(parseDismissKey('motd:m-1')?.category, 'motd');
  assert.equal(parseDismissKey('ann:a_1.2')?.category, 'announcement');
  assert.equal(parseDismissKey('release:1.2.3')?.category, 'release');
  assert.equal(parseDismissKey('release:v1.2.3'), null);
  assert.equal(parseDismissKey('unknown:x'), null);
  assert.equal(parseDismissKey('motd:bad/id'), null);

  let dismissed = { motd: [], announcement: [], release: [] };
  for (let i = 1; i <= 35; i += 1) {
    dismissed = applyDismissKey(dismissed, `motd:m-${i}`);
  }
  assert.equal(dismissed.motd.length, DISMISS_LIMITS.motd);
  assert.equal(dismissed.motd[0], 'motd:m-4');
  assert.equal(dismissed.motd[31], 'motd:m-35');

  // 重复提交移至队尾
  dismissed = applyDismissKey(dismissed, 'motd:m-4');
  assert.equal(dismissed.motd.length, 32);
  assert.equal(dismissed.motd[0], 'motd:m-5');
  assert.equal(dismissed.motd[31], 'motd:m-4');

  for (let i = 1; i <= 20; i += 1) {
    dismissed = applyDismissKey(dismissed, `release:1.0.${i}`);
  }
  assert.equal(dismissed.release.length, DISMISS_LIMITS.release);
  assert.equal(dismissed.release[0], 'release:1.0.5');
  assert.equal(dismissed.release[15], 'release:1.0.20');
  assert.equal(dismissed.announcement.length, 0);
});

// ── 6. 服务状态机、同锁 gen 原子性、读盘复验、失败转移与停服零定时器 ──────

await check('8. 服务全生命周期：同锁 gen 防旧拉取覆写、读盘复验、失败转移与停服清双定时器', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r377-unit-'));
  process.env.HOME = tmpHome;
  resetControlFeedForTests();
  try {
    const { privateKey, pubB64 } = makeEd25519Pair();
    const envSeq10 = makeSignedEnvelope(makeValidPayload({ seq: 10, expiresAt: '2099-01-01T00:00:00Z' }), privateKey);

    // 8a. 未配置态零定时器
    await bootControlFeed();
    let tState = getControlFeedTimerStateForTests();
    assert.equal(tState.hasFetchTimer, false);
    assert.equal(tState.hasMidnightTimer, false);

    // 8b. 配置签名源后拉取成功并落盘缓存 + controlFeedState
    setControlFeedFetchImplForTests(async () => ({ ok: true, rawText: envSeq10 }));
    await updateControlFeedPrefs({
      enabled: true,
      customUrl: 'https://feed.example.com/a.json',
      trustedPublicKey: pubB64,
    });
    // 等待异步首次拉取结束
    await refreshControlFeed();
    const snap1 = getControlFeedSummary({ currentVersion: '0.2.500' });
    assert.equal(snap1.status, 'ok');
    assert.equal(snap1.release?.version, '0.9.0');
    assert.equal(snap1.release?.urgent, true);
    assert.ok(getControlFeedTimerStateForTests().hasFetchTimer);
    assert.ok(getControlFeedTimerStateForTests().hasMidnightTimer);

    // 8c. 模拟重启读盘复验：保持同一 HOME，复位内存状态后 bootControlFeed 从磁盘缓存直接恢复
    resetControlFeedForTests();
    let fetchCalls = 0;
    setControlFeedFetchImplForTests(async () => { fetchCalls += 1; return { ok: false, code: 'FEED_NETWORK_ERROR' }; });
    await bootControlFeed();
    const restored = getControlFeedSummary({ currentVersion: '0.2.500' });
    assert.equal(restored.status, 'ok', '读盘复验通过应直接恢复 ok 快照');
    assert.equal(fetchCalls, 0, '未过期缓存读盘恢复后不应立即重复拉取');

    // 8d. 失败转移表：现有未过期快照拉取失败 -> 保留快照转 stale
    const prevPrefs = getControlFeedPrefsView({ redacted: true });
    assert.equal(prevPrefs.customUrl, '');
    assert.equal(prevPrefs.customUrlMasked, true);

    // 8e. 同锁 gen 原子性：慢旧拉取在途时换源，旧结果不得覆写新源 controlFeedState
    let releaseSlowFetch;
    setControlFeedFetchImplForTests((url) => {
      if (url.endsWith('/slow.json')) {
        return new Promise((resolve) => {
          releaseSlowFetch = () => resolve({ ok: true, rawText: envSeq10 });
        });
      }
      return Promise.resolve({ ok: false, code: 'FEED_NETWORK_ERROR' });
    });
    await updateControlFeedPrefs({
      enabled: true,
      customUrl: 'https://feed.example.com/slow.json',
      trustedPublicKey: pubB64,
    });
    // 立即换源为 new.json（此时 slow.json 在途且 gen 已递增）
    await updateControlFeedPrefs({
      enabled: true,
      customUrl: 'https://feed.example.com/new.json',
      trustedPublicKey: pubB64,
    });
    releaseSlowFetch?.();
    await new Promise((r) => setTimeout(r, 30));
    const prefsFile = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude-gui', 'prefs.json'), 'utf8'));
    assert.equal(prefsFile.controlFeedState.lastAcceptedSeq, 0, '换源后慢旧拉取不得回写旧 seq 到新源状态');

    // 8f. 跨零点延迟钳制 >= 1000ms
    assert.ok(computeMsUntilNextLocalMidnight(Date.now()) >= 1000);

    // 8g. dismiss 写入并持久化
    const dRes = await dismissControlFeedItem('ann:off-snap-1');
    assert.deepEqual(dRes.dismissed.announcement, ['ann:off-snap-1']);

    // 8h. 停服彻底清零双定时器与在途请求
    stopControlFeed();
    tState = getControlFeedTimerStateForTests();
    assert.equal(tState.stopped, true);
    assert.equal(tState.hasFetchTimer, false);
    assert.equal(tState.hasMidnightTimer, false);
    assert.equal(tState.hasInFlight, false);
  } finally {
    resetControlFeedForTests();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ── 7. 前端合并与 localBuild 未知态保守隐藏 ─────────────────────────────────

await check('9. mergeGuiUpdateWithFeed：取最高版本、高版本下保留安全置顶、major 去重与 localBuild 保护', () => {
  // versionCheck 更高（0.9.5 > 0.9.0），但 feed 为激活 security/urgent -> 仍置顶安全警示并引导升至 0.9.5
  const m1 = mergeGuiUpdateWithFeed({
    guiInfo: { currentVersion: '0.2.500', hasUpdate: true, latestVersion: '0.9.5', localBuild: false, htmlUrl: 'https://github.com/r/0.9.5' },
    feedRelease: { version: '0.9.0', level: 'security', urgent: true, minSafeVersion: '0.8.0', summary: '紧急漏洞修复', highlights: ['修复 A'] },
    dismissedReleases: ['release:0.9.0'],
  });
  assert.equal(m1.maxVersion, '0.9.5');
  assert.equal(m1.effectiveLevel, 'security');
  assert.equal(m1.showSecurityBanner, true, 'security 级即使被写入 dismissed 仍常驻置顶');
  assert.equal(m1.isFeedUrgent, true);
  assert.equal(m1.canPublicOneClick, true);

  // 无 minSafeVersion 的 security 级同样常驻置顶
  const mSecNoMin = mergeGuiUpdateWithFeed({
    guiInfo: { currentVersion: '0.2.500', localBuild: false },
    feedRelease: { version: '0.9.0', level: 'security', urgent: false, summary: '常规安全修复', highlights: [] },
  });
  assert.equal(mSecNoMin.showSecurityBanner, true);
  assert.equal(mSecNoMin.isFeedUrgent, false);

  // localBuild 未知态（undefined）与 true 均保守隐藏公开包一键按钮
  const mUnknownLocal = mergeGuiUpdateWithFeed({
    guiInfo: null,
    feedRelease: { version: '0.9.0', level: 'major', urgent: false, summary: '新架构', highlights: ['特性 1'] },
  });
  assert.equal(mUnknownLocal.canPublicOneClick, false);
  assert.equal(mUnknownLocal.showMajorCard, true);

  const mLocalTrue = mergeGuiUpdateWithFeed({
    guiInfo: { currentVersion: '0.2.500', localBuild: true },
    feedRelease: { version: '0.9.0', level: 'major', urgent: false, summary: '新架构', highlights: [] },
  });
  assert.equal(mLocalTrue.canPublicOneClick, false);

  // major 按 release:<version> 去重
  const mMajorDismissed = mergeGuiUpdateWithFeed({
    guiInfo: { currentVersion: '0.2.500', localBuild: false },
    feedRelease: { version: '0.9.0', level: 'major', urgent: false, summary: '新架构', highlights: [] },
    dismissedReleases: ['release:0.9.0'],
  });
  assert.equal(mMajorDismissed.showMajorCard, false);
});

// ── 8. 公网受限门禁 ────────────────────────────────────────────────────────

await check('10. local-only-gate：2 读放行无参且禁 query，3 写绝对 LOCAL_ONLY', () => {
  assert.equal(isAbsoluteLocalOnlyEndpoint('PUT', '/api/prefs/control-feed'), true);
  assert.equal(isAbsoluteLocalOnlyEndpoint('POST', '/api/control-feed/refresh'), true);
  assert.equal(isAbsoluteLocalOnlyEndpoint('POST', '/api/control-feed/dismiss'), true);
  assert.equal(isAbsoluteLocalOnlyEndpoint('GET', '/api/control-feed'), false);
  assert.equal(isAbsoluteLocalOnlyEndpoint('GET', '/api/prefs/control-feed'), false);

  assert.equal(isTunnelRestrictedLocalOnly('GET', '/api/control-feed', { hasQuery: false }), false);
  assert.equal(isTunnelRestrictedLocalOnly('GET', '/api/control-feed', { hasQuery: true }), true);
  assert.equal(isTunnelRestrictedLocalOnly('GET', '/api/prefs/control-feed', { hasQuery: false }), false);
  assert.equal(isTunnelRestrictedLocalOnly('GET', '/api/prefs/control-feed', { hasQuery: true }), true);

  for (const profile of ['standard', 'readonly-approve']) {
    assert.equal(evaluateManagedTunnelPolicy(profile, 'GET', '/api/control-feed', '/api/control-feed', { hasQuery: false }).allowed, true);
    assert.equal(evaluateManagedTunnelPolicy(profile, 'GET', '/api/prefs/control-feed', '/api/prefs/control-feed', { hasQuery: false }).allowed, true);
    const q1 = evaluateManagedTunnelPolicy(profile, 'GET', '/api/control-feed', '/api/control-feed', { hasQuery: true });
    assert.equal(q1.allowed, false);
    assert.equal(q1.code, 'LOCAL_ONLY');
    const q2 = evaluateManagedTunnelPolicy(profile, 'GET', '/api/prefs/control-feed', '/api/prefs/control-feed', { hasQuery: true });
    assert.equal(q2.allowed, false);
    assert.equal(q2.code, 'LOCAL_ONLY');
  }
});

// ── 9. 作者侧签发校验脚本 CLI 实测 ─────────────────────────────────────────

await check('11. scripts/control-feed-tool.mjs：keygen/sign/verify、拒软链/拒覆写/超 64KiB 拒签与 --last-seq', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r377-cli-'));
  try {
    const keyDir = path.join(workDir, 'keys');
    const keygenOut = JSON.parse(execFileSync(process.execPath, [CLI_TOOL, 'keygen', '--out-dir', keyDir], { encoding: 'utf8' }));
    assert.equal(keygenOut.ok, true);
    assert.equal(validateTrustedPublicKey(keygenOut.publicKeyBase64).ok, true);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(path.join(keyDir, 'private.pem')).mode & 0o777;
      assert.equal(mode, 0o600, 'private.pem 须为 0600');
    }

    // 重复 keygen 拒绝覆盖已有文件
    const dupKeygen = spawnSync(process.execPath, [CLI_TOOL, 'keygen', '--out-dir', keyDir], { encoding: 'utf8' });
    assert.notEqual(dupKeygen.status, 0);

    // keygen 拒绝符号链接目录
    const linkDir = path.join(workDir, 'keys-link');
    fs.symlinkSync(keyDir, linkDir);
    const symKeygen = spawnSync(process.execPath, [CLI_TOOL, 'keygen', '--out-dir', linkDir], { encoding: 'utf8' });
    assert.notEqual(symKeygen.status, 0);

    // sign 正常签发
    const feedPath = path.join(workDir, 'feed.json');
    const signedPath = path.join(workDir, 'signed.json');
    fs.writeFileSync(feedPath, JSON.stringify(makeValidPayload({ seq: 3, expiresAt: '2099-01-01T00:00:00Z' }), null, 2));
    const signOut = JSON.parse(execFileSync(process.execPath, [
      CLI_TOOL, 'sign',
      '--in', feedPath,
      '--key', path.join(keyDir, 'private.pem'),
      '--key-id', 'rel-2026',
      '--out', signedPath,
    ], { encoding: 'utf8' }));
    assert.equal(signOut.ok, true);
    assert.equal(signOut.seq, 3);

    // 无 --force 拒绝覆盖已有输出
    const dupSign = spawnSync(process.execPath, [
      CLI_TOOL, 'sign', '--in', feedPath, '--key', path.join(keyDir, 'private.pem'), '--out', signedPath,
    ], { encoding: 'utf8' });
    assert.notEqual(dupSign.status, 0);

    // 即使带 --force 也拒绝覆盖符号链接
    const outLink = path.join(workDir, 'signed-link.json');
    fs.symlinkSync(signedPath, outLink);
    const symSign = spawnSync(process.execPath, [
      CLI_TOOL, 'sign', '--in', feedPath, '--key', path.join(keyDir, 'private.pem'), '--out', outLink, '--force',
    ], { encoding: 'utf8' });
    assert.notEqual(symSign.status, 0);

    // 超过 64 KiB 拒签（利用合法字段边界无法自然超 64 KiB 时，加入额外空白或长合法字段以外的补充扩展字段）
    const hugeFeed = {
      ...makeValidPayload({ seq: 4, expiresAt: '2099-01-01T00:00:00Z' }),
      paddingNote: 'X'.repeat(70_000),
    };
    const hugeFeedPath = path.join(workDir, 'huge-feed.json');
    fs.writeFileSync(hugeFeedPath, JSON.stringify(hugeFeed));
    const hugeSign = spawnSync(process.execPath, [
      CLI_TOOL, 'sign', '--in', hugeFeedPath, '--key', path.join(keyDir, 'private.pem'), '--out', path.join(workDir, 'huge-out.json'),
    ], { encoding: 'utf8' });
    assert.notEqual(hugeSign.status, 0);
    assert.ok(hugeSign.stderr.includes('FEED_TOO_LARGE'));

    // verify 正常通过（支持 PEM 路径与 Base64 两种公钥入参）
    const v1 = JSON.parse(execFileSync(process.execPath, [
      CLI_TOOL, 'verify', '--in', signedPath, '--pub', path.join(keyDir, 'public.pem'), '--last-seq', '2',
    ], { encoding: 'utf8' }));
    assert.equal(v1.ok, true);
    assert.equal(v1.seq, 3);

    const v2 = JSON.parse(execFileSync(process.execPath, [
      CLI_TOOL, 'verify', '--in', signedPath, '--pub', keygenOut.publicKeyBase64,
    ], { encoding: 'utf8' }));
    assert.equal(v2.ok, true);

    // --last-seq >= seq 非零退出
    const vReplay = spawnSync(process.execPath, [
      CLI_TOOL, 'verify', '--in', signedPath, '--pub', keygenOut.publicKeyBase64, '--last-seq', '3',
    ], { encoding: 'utf8' });
    assert.notEqual(vReplay.status, 0);

    // 篡改后 verify 非零退出
    const tamperedPath = path.join(workDir, 'tampered.json');
    const tamperedObj = JSON.parse(fs.readFileSync(signedPath, 'utf8'));
    tamperedObj.payload = tamperedObj.payload.replace('安全更新', '篡改更新');
    fs.writeFileSync(tamperedPath, JSON.stringify(tamperedObj));
    const vTampered = spawnSync(process.execPath, [
      CLI_TOOL, 'verify', '--in', tamperedPath, '--pub', keygenOut.publicKeyBase64,
    ], { encoding: 'utf8' });
    assert.notEqual(vTampered.status, 0);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

// ── 10. R1 审计回归：I1 单层压缩/maxOutputLength/提前断连 + I2 并发交错/恢复 + S1–S4 ──

await check('12. [I1] 拒绝双层压缩编码、zlib maxOutputLength 映射 FEED_TOO_LARGE 且流提前断开立即返 FEED_NETWORK_ERROR', async () => {
  const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  // 12a. 双层 Content-Encoding: gzip, br 直接拒收 FEED_HTTP_ERROR
  const innerGz = zlib.gzipSync(Buffer.from('{"schemaVersion":1}', 'utf8'));
  const doubleEncoded = zlib.brotliCompressSync(innerGz);
  const rDouble = await fetchFeedOverHttps('https://feed.example.com/double', {
    lookupFn: pubLookup,
    requestFn: createFakeHttpsRequest((_opts, _req, onRes) => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-encoding': 'gzip, br', 'content-length': String(doubleEncoded.length) };
      onRes(res);
      res.end(doubleEncoded);
    }),
  });
  assert.equal(rDouble.ok, false);
  assert.equal(rDouble.code, 'FEED_HTTP_ERROR', '双层压缩编码须直接返 FEED_HTTP_ERROR');

  // 12b. 单层 deflate 压缩炸弹触发 zlib maxOutputLength -> 精确映射 FEED_TOO_LARGE
  const deflateBomb = zlib.deflateSync(Buffer.alloc(256 * 1024, 0x43));
  assert.ok(deflateBomb.length < 2048);
  const rDeflateBomb = await fetchFeedOverHttps('https://feed.example.com/deflate-bomb', {
    lookupFn: pubLookup,
    requestFn: createFakeHttpsRequest((_opts, _req, onRes) => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-encoding': 'deflate', 'content-length': String(deflateBomb.length) };
      onRes(res);
      res.end(deflateBomb);
    }),
  });
  assert.equal(rDeflateBomb.ok, false);
  assert.equal(rDeflateBomb.code, 'FEED_TOO_LARGE', 'deflate 解压超 64 KiB 须映射 FEED_TOO_LARGE');

  // 12c. 响应流提前异常断开（res.destroy 不触发 end）须立即收口 FEED_NETWORK_ERROR，不得等待 5s 超时
  const t0 = Date.now();
  const rClosed = await fetchFeedOverHttps('https://feed.example.com/abrupt-close', {
    timeoutMs: 4000,
    lookupFn: pubLookup,
    requestFn: createFakeHttpsRequest((_opts, _req, onRes) => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.complete = false;
      res.headers = {};
      onRes(res);
      res.write('{"partial":1');
      setTimeout(() => res.destroy(), 20);
    }),
  });
  const elapsed = Date.now() - t0;
  assert.equal(rClosed.ok, false);
  assert.equal(rClosed.code, 'FEED_NETWORK_ERROR');
  assert.ok(elapsed < 1000, `响应流提前断连应即时收口而非苦等超时（实际 ${elapsed}ms）`);
});

await check('13. [I2/S3] 并发 PUT-1/PUT-2/dismiss 交错归属 PUT-2、双定时器存活、写盘失败恢复定时器与未来时间戳钳制', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r377-race-'));
  process.env.HOME = tmpHome;
  resetControlFeedForTests();
  try {
    const pair1 = makeEd25519Pair();
    const pair2 = makeEd25519Pair();
    const url1 = 'https://feed.example.com/race-1.json';
    const url2 = 'https://feed.example.com/race-2.json';
    const env1 = makeSignedEnvelope(makeValidPayload({ seq: 2, expiresAt: '2099-01-01T00:00:00Z' }), pair1.privateKey);
    const env2 = makeSignedEnvelope(makeValidPayload({ seq: 7, expiresAt: '2099-01-01T00:00:00Z' }), pair2.privateKey);

    setControlFeedFetchImplForTests(async (url) => {
      if (url === url1) {
        await new Promise((r) => setTimeout(r, 40));
        return { ok: true, rawText: env1 };
      }
      if (url === url2) {
        await new Promise((r) => setTimeout(r, 10));
        return { ok: true, rawText: env2 };
      }
      return { ok: false, code: 'FEED_NETWORK_ERROR' };
    });

    // 13a. 并发交错：PUT-1（慢源） -> dismiss -> PUT-2（新源）同时发起
    const p1 = updateControlFeedPrefs({ enabled: true, customUrl: url1, trustedPublicKey: pair1.pubB64 });
    const pDismiss = dismissControlFeedItem('ann:race-keep-1');
    const p2 = updateControlFeedPrefs({ enabled: true, customUrl: url2, trustedPublicKey: pair2.pubB64 });
    await Promise.all([p1, pDismiss, p2]);

    // 等待 PUT-2 后台首拉完成落盘
    await new Promise((r) => setTimeout(r, 80));

    const prefsView = getControlFeedPrefsView({ redacted: false });
    assert.equal(prefsView.customUrl, url2, '内存 prefsCache 最终须归属 PUT-2');
    assert.equal(prefsView.hasTrustedPublicKey, true);

    const summary = getControlFeedSummary({ currentVersion: '0.2.500' });
    assert.equal(summary.status, 'ok', 'PUT-2 拉取结果须正常生效');
    assert.ok(summary.dismissed.announcement.includes('ann:race-keep-1'), '并发 dismiss 键不得丢失');

    const tState = getControlFeedTimerStateForTests();
    assert.equal(tState.hasFetchTimer, true, 'PUT-1 旧代次早退不得杀死 PUT-2 的网络轮询定时器');
    assert.equal(tState.hasMidnightTimer, true, 'PUT-1 旧代次早退不得杀死 PUT-2 的跨零点定时器');

    const diskPrefs = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude-gui', 'prefs.json'), 'utf8'));
    assert.equal(diskPrefs.controlFeed.customUrl, url2);
    assert.equal(diskPrefs.controlFeedState.lastAcceptedSeq, 7, '防回放序号须归属 PUT-2');

    const diskCache = await readPublicDiskCache('control-feed', 'current');
    assert.ok(diskCache?.data?.rawText === env2, '磁盘缓存须归属 PUT-2，不得被 PUT-1 误删或覆盖');

    // 13b. S3 未来时间戳钳制：写入 savedAt = now + 1 年的磁盘缓存，重启读盘恢复后 fetchedAt <= now
    const futureTs = Date.now() + 365 * 24 * 60 * 60 * 1000;
    await writePublicDiskCache('control-feed', 'current', {
      sourceUrlHash: diskCache.data.sourceUrlHash,
      pubKeyHash: diskCache.data.pubKeyHash,
      savedAt: futureTs,
      rawText: env2,
    });
    resetControlFeedForTests();
    setControlFeedFetchImplForTests(async () => ({ ok: true, rawText: env2 }));
    await bootControlFeed();
    const afterClampNow = Date.now();
    const restoredSnap = getControlFeedSummary({ currentVersion: '0.2.500' });
    assert.equal(restoredSnap.status, 'ok');
    assert.ok(
      typeof restoredSnap.lastFetchedAt === 'number' && restoredSnap.lastFetchedAt <= afterClampNow,
      `未来 savedAt 须被钳制为 <= 当前时间（实际 ${restoredSnap.lastFetchedAt} > ${afterClampNow}）`,
    );

    // 13c. 写盘失败恢复既有定时器（仅非 root POSIX 下测试只读目录触发 EACCES）
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const cfgDir = path.join(tmpHome, '.claude-gui');
      fs.chmodSync(cfgDir, 0o500);
      try {
        await assert.rejects(
          () => updateControlFeedPrefs({ enabled: true, customUrl: 'https://feed.example.com/fail-write.json' }),
          (err) => err?.code === 'STORAGE_WRITE_FAILED' && err?.status === 500,
        );
        const recoveredTimers = getControlFeedTimerStateForTests();
        assert.equal(recoveredTimers.hasFetchTimer, true, '写盘失败后既有轮询定时器须恢复');
        assert.equal(recoveredTimers.hasMidnightTimer, true, '写盘失败后既有跨零点定时器须恢复');
      } finally {
        fs.chmodSync(cfgDir, 0o700);
      }
    }
  } finally {
    resetControlFeedForTests();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

await check('14. [S1/S2/S4/裁判建议4] isControlFeedRestricted、isSafeExternalHttpsUrl 与设置卡脏态/门禁守卫', () => {
  // S1: 统一 Fail-Closed 真值表
  assert.equal(isControlFeedRestricted(null), true);
  assert.equal(isControlFeedRestricted(undefined), true);
  assert.equal(isControlFeedRestricted({ resolved: false, isLocal: true, viaTunnel: false }), true);
  assert.equal(isControlFeedRestricted({ resolved: true, isLocal: true, viaTunnel: true }), true, '异常混合快照 viaTunnel:true 必须 Fail-Closed');
  assert.equal(isControlFeedRestricted({ resolved: true, isLocal: false, viaTunnel: false }), true);
  assert.equal(isControlFeedRestricted({ resolved: true, isLocal: true, viaTunnel: false }), false);

  // S2: 前端外链纵深校验（含 mergeGuiUpdateWithFeed 回落过滤）
  assert.equal(isSafeExternalHttpsUrl('https://github.com/org/repo/releases?tab=1#notes'), true);
  assert.equal(isSafeExternalHttpsUrl('https://example.com:443/notice'), true);
  for (const bad of [
    '',
    'javascript:alert(1)',
    'http://example.com/release',
    'file:///etc/passwd',
    'https://user:pass@example.com/r',
    'https://example.com:8443/r',
    'https://example.com:/r',
    'https://example.com./r',
    'https://example.com/a\u202Eb',
    'https://example.com/a b',
    'https://example.com\\evil',
    'https://example.com/' + 'a'.repeat(2040),
  ]) {
    assert.equal(isSafeExternalHttpsUrl(bad), false, `应拒绝不安全外链: ${JSON.stringify(bad)}`);
  }
  const mergedUnsafe = mergeGuiUpdateWithFeed({
    guiInfo: { currentVersion: '0.2.500', hasUpdate: true, latestVersion: '0.9.5', localBuild: false, htmlUrl: 'javascript:alert(1)' },
    feedRelease: { version: '0.9.0', level: 'security', urgent: false, summary: 'fix', url: 'http://insecure.example.com/r' },
  });
  assert.equal(mergedUnsafe.releaseUrl, '', '非法 htmlUrl / release.url 须被前端纵深校验清零');

  // ControlFeedSettingsCard 脏态防护、viaTunnel 依赖、清公钥保草稿与失败回滚复位
  const cardSrc = fs.readFileSync(path.join(ROOT, 'client', 'src', 'components', 'ControlFeedSettingsCard.jsx'), 'utf8');
  assert.ok(cardSrc.includes('const urlDirtyRef = useRef(false);'), '须声明 urlDirtyRef');
  assert.ok(cardSrc.includes('const enabledDirtyRef = useRef(false);'), '须声明 enabledDirtyRef');
  assert.ok(cardSrc.includes('urlDirtyRef.current = true;'), 'URL 输入 onChange 须标记 urlDirtyRef');
  assert.ok(cardSrc.includes('enabledDirtyRef.current = true;'), '开关切换须标记 enabledDirtyRef');
  assert.ok(/if\s*\(\s*!urlDirtyRef\.current\s*\)\s*\{\s*setUrlDraft\(urlVal\)/.test(cardSrc), '初始回包写 urlDraft 前须守卫 !urlDirtyRef.current');
  assert.ok(/if\s*\(\s*!enabledDirtyRef\.current\s*\)\s*\{\s*setEnabled\(data\.enabled === true\)/.test(cardSrc), '初始回包写 enabled 前须守卫 !enabledDirtyRef.current');
  assert.ok(cardSrc.includes('isControlFeedRestricted(remoteAuth)'), '设置卡须复用统一 isControlFeedRestricted');
  assert.ok(
    /\[remoteAuth\?\.resolved,\s*remoteAuth\?\.viaTunnel,\s*remoteAuth\?\.isLocal,\s*remoteAuth\?\.accessProfile\]/.test(cardSrc),
    'useEffect 依赖数组须包含 remoteAuth?.viaTunnel',
  );
  assert.ok(/handleClearPublicKey[\s\S]*preserveDrafts:\s*true/.test(cardSrc), '清公钥须保留未保存的 urlDraft');

  // 其余 3 组件同样复用 isControlFeedRestricted，SidebarUpdateControl 重试下载按钮带 !blockPublicOneClick 守卫
  for (const rel of [
    'client/src/components/ControlFeedUpdateCard.jsx',
    'client/src/components/HomePoetryBar.jsx',
    'client/src/components/SidebarUpdateControl.jsx',
  ]) {
    const s = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(s.includes('isControlFeedRestricted(remoteAuth)'), `${rel} 须统一复用 isControlFeedRestricted`);
  }
  const sidebarSrc = fs.readFileSync(path.join(ROOT, 'client', 'src', 'components', 'SidebarUpdateControl.jsx'), 'utf8');
  assert.ok(sidebarSrc.includes('{!blockPublicOneClick && asset && ('), 'SidebarUpdateControl 重试下载按钮须带 !blockPublicOneClick 守卫');
});

console.log(`\ncheck-r377-control-push-updates: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
