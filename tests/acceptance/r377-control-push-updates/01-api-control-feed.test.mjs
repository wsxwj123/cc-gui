// r377-control-push-updates API 纯黑盒验收测试（共 12 条：T01–T12）
// 仅依赖 .devflow/r377-control-push-updates-接口.md 对外契约：零内部源码导入、零内部层 mock。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALLOWED_ERROR_CODES,
  assertControlFeedSnapshotShape,
  assertNoStore,
  assertSanitizedError,
  generateEd25519SpkiBase64,
  generateRsaSpkiBase64,
  httpRaw,
  sleep,
  startIsolatedServer,
} from './helpers/harness.mjs';

const TEST_FEED_URL = 'https://feed.invalid/control.json';
const TEST_FEED_URL_ALT = 'https://other.invalid/control.json';
const SECRET_FEED_URL = 'https://feed.invalid/private-channel-9981/control.json';

test('T01 [§1/§3.1/§3.2] 默认未配置态返回精确脱敏快照与偏好，且全响应带 Cache-Control: no-store', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t01' });
  try {
    const feedRes = await srv.api('GET', '/api/control-feed');
    assert.equal(feedRes.status, 200, `GET /api/control-feed 应返 200，实际 ${feedRes.status}: ${feedRes.text}`);
    assertNoStore(feedRes, 'GET /api/control-feed');
    assertControlFeedSnapshotShape(feedRes.json, '默认快照');
    assert.equal(feedRes.json.enabled, false);
    assert.equal(feedRes.json.configured, false);
    assert.equal(feedRes.json.sourceKind, 'none');
    assert.ok(
      feedRes.json.status === 'unconfigured' || feedRes.json.status === 'disabled',
      `默认未配置态 status 须为 unconfigured 或 disabled，实际 ${feedRes.json.status}`,
    );
    assert.equal(feedRes.json.lastFetchedAt, null);
    assert.equal(feedRes.json.errorCode, null);
    assert.equal(feedRes.json.motd, null);
    assert.equal(feedRes.json.announcement, null);
    assert.equal(feedRes.json.release, null);
    assert.deepEqual(feedRes.json.dismissed, { motd: [], announcement: [], release: [] });

    const prefsRes = await srv.api('GET', '/api/prefs/control-feed');
    assert.equal(prefsRes.status, 200, `GET /api/prefs/control-feed 应返 200，实际 ${prefsRes.status}: ${prefsRes.text}`);
    assertNoStore(prefsRes, 'GET /api/prefs/control-feed');
    assert.deepEqual(prefsRes.json, {
      ok: true,
      enabled: false,
      customUrl: '',
      hasTrustedPublicKey: false,
      customUrlMasked: false,
    });
  } finally {
    await srv.stop();
  }
});

test('T02 [§3] 全 4 条端点拒绝未列出的 HTTP 方法并保持 Cache-Control: no-store', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t02' });
  try {
    const matrix = [
      ['/api/control-feed', ['POST', 'PUT', 'DELETE', 'PATCH']],
      ['/api/prefs/control-feed', ['POST', 'DELETE', 'PATCH']],
      ['/api/control-feed/refresh', ['GET', 'PUT', 'DELETE', 'PATCH']],
      ['/api/control-feed/dismiss', ['GET', 'PUT', 'DELETE', 'PATCH']],
    ];
    for (const [endpoint, methods] of matrix) {
      for (const method of methods) {
        const res = await srv.api(method, endpoint, method === 'GET' || method === 'DELETE' ? undefined : {});
        assert.equal(
          res.status,
          405,
          `${method} ${endpoint} 应返回 405 Method Not Allowed，实际 ${res.status}: ${res.text}`,
        );
        assertNoStore(res, `${method} ${endpoint}`);
        assert.equal(res.json?.ok, false, `${method} ${endpoint} 响应 ok 须为 false`);
      }
    }
  } finally {
    await srv.stop();
  }
});

test('T03 [§3.3] PUT /api/prefs/control-feed 拒绝非法请求体并返回 400 INVALID_INPUT', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t03' });
  try {
    const badRaw = await srv.api('PUT', '/api/prefs/control-feed', '{not-json', {
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(badRaw.status, 400);
    assertNoStore(badRaw, '非 JSON body');
    assert.equal(badRaw.json?.ok, false);
    assert.equal(badRaw.json?.code, 'INVALID_INPUT');

    const badCases = [
      ['空对象', {}],
      ['enabled 非布尔', { enabled: 'true', customUrl: '' }],
      ['customUrl 非字符串', { enabled: false, customUrl: 123 }],
      ['trustedPublicKey 非字符串', { enabled: false, customUrl: '', trustedPublicKey: 42 }],
      ['数组请求体', []],
      ['字符串请求体', 'invalid'],
    ];
    for (const [label, body] of badCases) {
      const res = await srv.api('PUT', '/api/prefs/control-feed', body);
      assert.equal(res.status, 400, `${label} 应返 400，实际 ${res.status}: ${res.text}`);
      assertNoStore(res, label);
      assert.equal(res.json?.ok, false, `${label}: ok 须为 false`);
      assert.equal(res.json?.code, 'INVALID_INPUT', `${label}: code 须为 INVALID_INPUT，实际 ${res.json?.code}`);
    }

    const after = await srv.api('GET', '/api/prefs/control-feed');
    assert.equal(after.status, 200);
    assert.equal(after.json.enabled, false);
    assert.equal(after.json.customUrl, '');
    assert.equal(after.json.hasTrustedPublicKey, false);
  } finally {
    await srv.stop();
  }
});

test('T04 [§2/§3.3] PUT /api/prefs/control-feed 严格拒绝非法与非公网 URL 且静态脱敏不回显原值', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t04' });
  try {
    const longPath = 'a'.repeat(2040);
    const badUrls = [
      ['http 明文', 'http://feed.invalid/control.json', 'feed.invalid'],
      ['ftp 协议', 'ftp://feed.invalid/control.json', 'feed.invalid'],
      ['javascript 伪协议', 'javascript:alert(1)', 'alert(1)'],
      ['含查询参数', 'https://feed.invalid/control.json?token=secret99', 'secret99'],
      ['含片段', 'https://feed.invalid/control.json#fragSecret', 'fragSecret'],
      ['含凭据分隔符', 'https://secretUser:secretPass@feed.invalid/control.json', 'secretPass'],
      ['非 443 端口', 'https://feed.invalid:8443/control.json', '8443'],
      ['含空白字符', 'https://feed.invalid/my path.json', 'my path'],
      ['含控制字符', 'https://feed.invalid/a\u0007b.json', 'feed.invalid'],
      ['超过 2048 字符', `https://feed.invalid/${longPath}`, longPath.slice(0, 32)],
      ['回环 IPv4', 'https://127.0.0.1/feed.json', '127.0.0.1'],
      ['localhost', 'https://localhost/feed.json', 'localhost'],
      ['回环 IPv6', 'https://[::1]/feed.json', '::1'],
      ['未指定地址', 'https://0.0.0.0/feed.json', '0.0.0.0'],
      ['私网 10/8', 'https://10.0.0.1/feed.json', '10.0.0.1'],
      ['私网 172.16/12', 'https://172.16.0.1/feed.json', '172.16.0.1'],
      ['私网 192.168/16', 'https://192.168.1.1/feed.json', '192.168.1.1'],
      ['链路本地 169.254/16', 'https://169.254.169.254/latest/meta-data', '169.254.169.254'],
      ['CGNAT 100.64/10', 'https://100.64.0.1/feed.json', '100.64.0.1'],
      ['ULA IPv6', 'https://[fc00::1]/feed.json', 'fc00'],
      ['十进制 IPv4 变形', 'https://2130706433/feed.json', '2130706433'],
      ['十六进制 IPv4 变形', 'https://0x7f000001/feed.json', '0x7f000001'],
    ];
    for (const [label, badUrl, secretToken] of badUrls) {
      const res = await srv.api('PUT', '/api/prefs/control-feed', {
        enabled: true,
        customUrl: badUrl,
      });
      assert.equal(res.status, 400, `${label} 应返 400，实际 ${res.status}: ${res.text}`);
      assertNoStore(res, label);
      assert.equal(res.json?.ok, false, `${label}: ok 须为 false`);
      assert.equal(res.json?.code, 'INVALID_FEED_URL', `${label}: code 须为 INVALID_FEED_URL，实际 ${res.json?.code}`);
      assert.ok(
        !String(res.text).includes(secretToken),
        `${label}: 错误响应不得回显敏感原值 (${secretToken}): ${res.text}`,
      );
      assertSanitizedError(res, srv.home, label);
    }
  } finally {
    await srv.stop();
  }
});

test('T05 [§2/§3.3] PUT /api/prefs/control-feed 校验 Ed25519 SPKI Base64 公钥并支持省略保留与空串清空', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t05' });
  try {
    const ed = generateEd25519SpkiBase64();
    const rsaB64 = generateRsaSpkiBase64();

    const badKeys = [
      ['PEM 格式', ed.pemPublicKey],
      ['RSA SPKI 公钥', rsaB64],
      ['非法 Base64', '!!!not-base64!!!'],
      ['超 128 字符', 'A'.repeat(132)],
      ['截断长度', ed.spkiBase64.slice(0, 20)],
    ];
    for (const [label, key] of badKeys) {
      const res = await srv.api('PUT', '/api/prefs/control-feed', {
        enabled: false,
        customUrl: '',
        trustedPublicKey: key,
      });
      assert.equal(res.status, 400, `${label} 应返 400，实际 ${res.status}: ${res.text}`);
      assertNoStore(res, label);
      assert.equal(res.json?.ok, false);
      assert.equal(res.json?.code, 'INVALID_PUBLIC_KEY', `${label}: code 须为 INVALID_PUBLIC_KEY，实际 ${res.json?.code}`);
    }

    // 设置合法 Ed25519 SPKI 公钥
    const setRes = await srv.api('PUT', '/api/prefs/control-feed', {
      enabled: false,
      customUrl: TEST_FEED_URL,
      trustedPublicKey: ed.spkiBase64,
    });
    assert.equal(setRes.status, 200, `合法 Ed25519 公钥应保存成功: ${setRes.text}`);
    assertNoStore(setRes, '设置合法公钥');
    assert.equal(setRes.json.hasTrustedPublicKey, true);
    assert.equal(setRes.json.customUrlMasked, false);

    // 省略 trustedPublicKey 保留原值
    const keepRes = await srv.api('PUT', '/api/prefs/control-feed', {
      enabled: false,
      customUrl: TEST_FEED_URL,
    });
    assert.equal(keepRes.status, 200);
    assert.equal(keepRes.json.hasTrustedPublicKey, true, '省略 trustedPublicKey 须保留既有公钥');

    // 重启后仍保留
    await srv.restart();
    const afterRestart = await srv.api('GET', '/api/prefs/control-feed');
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.json.hasTrustedPublicKey, true);
    assert.equal(afterRestart.json.customUrl, TEST_FEED_URL);

    // 传空字符串清空
    const clearRes = await srv.api('PUT', '/api/prefs/control-feed', {
      enabled: false,
      customUrl: TEST_FEED_URL,
      trustedPublicKey: '',
    });
    assert.equal(clearRes.status, 200);
    assert.equal(clearRes.json.hasTrustedPublicKey, false, '传空串 trustedPublicKey 须清空公钥');
  } finally {
    await srv.stop();
  }
});

test('T06 [§2/§3.1/§3.3/§3.4] 启用配置持久化、冷启动/关闭/清空状态流转且摘要隐藏源地址', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t06' });
  try {
    const putOn = await srv.api('PUT', '/api/prefs/control-feed', {
      enabled: true,
      customUrl: TEST_FEED_URL,
    });
    assert.equal(putOn.status, 200, `PUT 开启失败: ${putOn.text}`);
    assertNoStore(putOn, 'PUT 开启');
    assert.equal(putOn.json.enabled, true);
    assert.equal(putOn.json.customUrl, TEST_FEED_URL);
    assert.equal(putOn.json.customUrlMasked, false);

    // 摘要接口绝不返回数据源明文
    const snap = await srv.api('GET', '/api/control-feed');
    assert.equal(snap.status, 200);
    assertNoStore(snap, 'GET /api/control-feed (已配置)');
    assertControlFeedSnapshotShape(snap.json, '已配置快照');
    assert.equal(snap.json.enabled, true);
    assert.equal(snap.json.configured, true);
    assert.equal(snap.json.sourceKind, 'custom');
    assert.ok(!snap.text.includes('feed.invalid'), `摘要响应不得泄露源地址明文: ${snap.text}`);
    assert.ok(snap.json.status === 'stale' || snap.json.status === 'error', `无有效快照时状态须为 stale 或 error，实际 ${snap.json.status}`);

    // 重启后验证冷启动态（尚无快照时为 stale + FEED_PENDING，或迅速落入封闭错误码）
    await srv.restart();
    const coldPrefs = await srv.api('GET', '/api/prefs/control-feed');
    assert.equal(coldPrefs.status, 200);
    assert.equal(coldPrefs.json.enabled, true);
    assert.equal(coldPrefs.json.customUrl, TEST_FEED_URL);

    const coldSnap = await srv.api('GET', '/api/control-feed');
    assert.equal(coldSnap.status, 200);
    assertControlFeedSnapshotShape(coldSnap.json, '冷启动快照');
    assert.equal(coldSnap.json.sourceKind, 'custom');
    assert.ok(coldSnap.json.status === 'stale' || coldSnap.json.status === 'error');
    if (coldSnap.json.lastFetchedAt === null) {
      assert.ok(
        coldSnap.json.errorCode === 'FEED_PENDING' || ALLOWED_ERROR_CODES.has(coldSnap.json.errorCode),
        `冷启动 errorCode 须为 FEED_PENDING 或封闭枚举值，实际 ${coldSnap.json.errorCode}`,
      );
    }

    // 关闭开关后 refresh 返回 disabled
    const putOff = await srv.api('PUT', '/api/prefs/control-feed', {
      enabled: false,
      customUrl: TEST_FEED_URL,
    });
    assert.equal(putOff.status, 200);
    const refOff = await srv.api('POST', '/api/control-feed/refresh');
    assert.equal(refOff.status, 200);
    assertNoStore(refOff, 'POST refresh (disabled)');
    assertControlFeedSnapshotShape(refOff.json, '关闭态刷新');
    assert.equal(refOff.json.enabled, false);
    assert.equal(refOff.json.status, 'disabled');
    assert.equal(refOff.json.errorCode, null);

    // 开启但清空 customUrl 后 refresh 返回 unconfigured
    const putEmpty = await srv.api('PUT', '/api/prefs/control-feed', {
      enabled: true,
      customUrl: '',
    });
    assert.equal(putEmpty.status, 200);
    const refEmpty = await srv.api('POST', '/api/control-feed/refresh');
    assert.equal(refEmpty.status, 200);
    assertControlFeedSnapshotShape(refEmpty.json, '未配置态刷新');
    assert.equal(refEmpty.json.configured, false);
    assert.equal(refEmpty.json.status, 'unconfigured');
    assert.equal(refEmpty.json.errorCode, null);
  } finally {
    await srv.stop();
  }
});

test('T07 [§3.1/§3.3/§3.4] refresh 单飞冷却（15s 内复用结果）、封闭 errorCode 枚举与变更源清缓存', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t07' });
  try {
    const putRes = await srv.api('PUT', '/api/prefs/control-feed', {
      enabled: true,
      customUrl: TEST_FEED_URL,
    });
    assert.equal(putRes.status, 200);

    const first = await srv.api('POST', '/api/control-feed/refresh');
    assert.equal(first.status, 200);
    assertNoStore(first, '首次 refresh');
    assertControlFeedSnapshotShape(first.json, '首次 refresh');
    assert.ok(first.json.status === 'error' || first.json.status === 'stale');
    assert.ok(ALLOWED_ERROR_CODES.has(first.json.errorCode), `首次 refresh 须返回封闭错误码，实际 ${first.json.errorCode}`);
    assert.ok(!first.text.includes('feed.invalid'), 'refresh 响应不得泄露数据源地址');

    // 15 秒冷却内立即二次 refresh 须即时返回缓存快照
    const t0 = Date.now();
    const second = await srv.api('POST', '/api/control-feed/refresh');
    const elapsed = Date.now() - t0;
    assert.equal(second.status, 200);
    assertNoStore(second, '冷却内二次 refresh');
    assertControlFeedSnapshotShape(second.json, '冷却内二次 refresh');
    assert.ok(elapsed < 1500, `冷却内二次 refresh 须命中缓存快速返回，实际耗时 ${elapsed}ms`);
    assert.equal(second.json.lastFetchedAt, first.json.lastFetchedAt);
    assert.equal(second.json.errorCode, first.json.errorCode);

    // 更换源地址清空旧状态与冷却
    const ed = generateEd25519SpkiBase64();
    const swapRes = await srv.api('PUT', '/api/prefs/control-feed', {
      enabled: true,
      customUrl: TEST_FEED_URL_ALT,
      trustedPublicKey: ed.spkiBase64,
    });
    assert.equal(swapRes.status, 200);
    const afterSwap = await srv.api('POST', '/api/control-feed/refresh');
    assert.equal(afterSwap.status, 200);
    assertControlFeedSnapshotShape(afterSwap.json, '换源后 refresh');
    assert.ok(ALLOWED_ERROR_CODES.has(afterSwap.json.errorCode));
    assert.ok(!afterSwap.text.includes('other.invalid'));
  } finally {
    await srv.stop();
  }
});

test('T08 [§3.5] POST /api/control-feed/dismiss 严格拒绝非法带前缀标识', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t08' });
  try {
    const invalidIds = [
      undefined,
      null,
      123,
      '',
      'm-1',
      'foo:m-1',
      'motd:',
      'ann:',
      'release:',
      `motd:${'a'.repeat(81)}`,
      `ann:${'b'.repeat(81)}`,
      'motd:bad/slash',
      'ann:has space',
      'ann:<script>',
      'release:1.2',
      'release:v1.2.3',
      'release:1.2.3-beta.1',
      'release:01.2.3',
      'release:1.2.3.4',
      'release:-1.2.3',
    ];
    for (const id of invalidIds) {
      const body = id === undefined ? {} : { id };
      const res = await srv.api('POST', '/api/control-feed/dismiss', body);
      assert.equal(res.status, 400, `id=${JSON.stringify(id)} 应返 400，实际 ${res.status}: ${res.text}`);
      assertNoStore(res, `dismiss ${String(id)}`);
      assert.equal(res.json?.ok, false);
      assert.equal(res.json?.code, 'INVALID_INPUT', `id=${JSON.stringify(id)} code 须为 INVALID_INPUT，实际 ${res.json?.code}`);
    }
  } finally {
    await srv.stop();
  }
});

test('T09 [§3.5] POST /api/control-feed/dismiss 记录离快照键、重复移尾、三类独立 FIFO 上限与重启持久化', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t09' });
  try {
    // 1. 合法但不在当前快照内的键照常记录，且重复提交移至队尾
    for (const id of ['motd:m-1', 'motd:m-2', 'ann:a-1', 'ann:a-2', 'release:1.0.0', 'release:1.1.0']) {
      const r = await srv.api('POST', '/api/control-feed/dismiss', { id });
      assert.equal(r.status, 200, `dismiss ${id} 应返 200: ${r.text}`);
      assertNoStore(r, `dismiss ${id}`);
      assert.equal(r.json?.ok, true);
    }
    const bump = await srv.api('POST', '/api/control-feed/dismiss', { id: 'motd:m-1' });
    assert.equal(bump.status, 200);
    assert.deepEqual(bump.json.dismissed.motd, ['motd:m-2', 'motd:m-1'], '重复提交须移至队尾刷新顺序');
    assert.deepEqual(bump.json.dismissed.announcement, ['ann:a-1', 'ann:a-2']);
    assert.deepEqual(bump.json.dismissed.release, ['release:1.0.0', 'release:1.1.0']);

    // 2. 金句满 32 FIFO 淘汰（再写入 31 条：m-new-01..m-new-31，总数超 32，最旧 m-2 应被淘汰，m-1 与 m-new-31 保留）
    for (let i = 1; i <= 31; i += 1) {
      const r = await srv.api('POST', '/api/control-feed/dismiss', { id: `motd:m-new-${String(i).padStart(2, '0')}` });
      assert.equal(r.status, 200);
    }
    // 3. 公告满 32 FIFO 淘汰（再写入 31 条，a-1 淘汰，a-2 与 a-new-31 保留）
    for (let i = 1; i <= 31; i += 1) {
      const r = await srv.api('POST', '/api/control-feed/dismiss', { id: `ann:a-new-${String(i).padStart(2, '0')}` });
      assert.equal(r.status, 200);
    }
    // 4. 发布满 16 FIFO 淘汰（再写入 15 条，1.0.0 淘汰，1.1.0 与 2.0.15 保留）
    let lastDismissed = null;
    for (let i = 1; i <= 15; i += 1) {
      const r = await srv.api('POST', '/api/control-feed/dismiss', { id: `release:2.0.${i}` });
      assert.equal(r.status, 200);
      lastDismissed = r.json.dismissed;
    }

    assert.equal(lastDismissed.motd.length, 32, 'motd 已读上限须为 32');
    assert.equal(lastDismissed.motd[0], 'motd:m-1');
    assert.equal(lastDismissed.motd[31], 'motd:m-new-31');
    assert.ok(!lastDismissed.motd.includes('motd:m-2'), 'motd 最旧项须按 FIFO 淘汰');

    assert.equal(lastDismissed.announcement.length, 32, 'announcement 已读上限须为 32');
    assert.equal(lastDismissed.announcement[0], 'ann:a-2');
    assert.equal(lastDismissed.announcement[31], 'ann:a-new-31');
    assert.ok(!lastDismissed.announcement.includes('ann:a-1'), 'announcement 最旧项须按 FIFO 淘汰');

    assert.equal(lastDismissed.release.length, 16, 'release 已读上限须为 16');
    assert.equal(lastDismissed.release[0], 'release:1.1.0');
    assert.equal(lastDismissed.release[15], 'release:2.0.15');
    assert.ok(!lastDismissed.release.includes('release:1.0.0'), 'release 最旧项须按 FIFO 淘汰');

    // 5. 重启持久化
    await srv.restart();
    const after = await srv.api('GET', '/api/control-feed');
    assert.equal(after.status, 200);
    assert.deepEqual(after.json.dismissed, lastDismissed, '重启后 dismissed 须完整持久化');
  } finally {
    await srv.stop();
  }
});

test('T10 [§3.1–§3.5] 公网受限档（standard / readonly-approve）只读脱敏、禁查询参数且写端点全返 403 LOCAL_ONLY', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t10', enableFakeCloudflared: true });
  try {
    const ed = generateEd25519SpkiBase64();
    const seedPrefs = await srv.api('PUT', '/api/prefs/control-feed', {
      enabled: true,
      customUrl: SECRET_FEED_URL,
      trustedPublicKey: ed.spkiBase64,
    });
    assert.equal(seedPrefs.status, 200);

    for (const profile of ['standard', 'readonly-approve']) {
      const tun = await srv.startTunnelAndLogin(profile, `r377-${profile}`, 'R377!SecGate#2026', '203.0.113.77');
      try {
        // 1. 只读摘要：200 + no-store + 不含自定义地址明文
        const pubFeed = await httpRaw(srv.port, {
          method: 'GET',
          path: '/api/control-feed',
          headers: tun.headers(),
        });
        assert.equal(pubFeed.status, 200, `${profile} GET /api/control-feed 应返 200: ${pubFeed.text}`);
        assertNoStore(pubFeed, `${profile} GET /api/control-feed`);
        assertControlFeedSnapshotShape(pubFeed.json, `${profile} 公网摘要`);
        assert.ok(!pubFeed.text.includes('feed.invalid'), `${profile} 摘要不得泄露自定义域`);
        assert.ok(!pubFeed.text.includes('private-channel-9981'), `${profile} 摘要不得泄露自定义路径`);

        // 2. 只读偏好：200 + no-store + customUrl 置空且 customUrlMasked: true
        const pubPrefs = await httpRaw(srv.port, {
          method: 'GET',
          path: '/api/prefs/control-feed',
          headers: tun.headers(),
        });
        assert.equal(pubPrefs.status, 200, `${profile} GET /api/prefs/control-feed 应返 200: ${pubPrefs.text}`);
        assertNoStore(pubPrefs, `${profile} GET /api/prefs/control-feed`);
        assert.deepEqual(pubPrefs.json, {
          ok: true,
          enabled: true,
          customUrl: '',
          hasTrustedPublicKey: true,
          customUrlMasked: true,
        });
        assert.ok(!pubPrefs.text.includes('feed.invalid'));
        assert.ok(!pubPrefs.text.includes('private-channel-9981'));

        // 3. 受限态携带任意查询参数一律拒收
        for (const qPath of [
          '/api/control-feed?a=1',
          '/api/control-feed?a=',
          '/api/prefs/control-feed?a=1',
          '/api/prefs/control-feed?a=',
        ]) {
          const qRes = await httpRaw(srv.port, {
            method: 'GET',
            path: qPath,
            headers: tun.headers(),
          });
          assert.equal(qRes.status, 403, `${profile} ${qPath} 应返 403，实际 ${qRes.status}: ${qRes.text}`);
          assertNoStore(qRes, `${profile} ${qPath}`);
        }

        // 4. 所有写/刷新/隐藏接口一律返回 403 LOCAL_ONLY
        for (const [m, p, body] of [
          ['PUT', '/api/prefs/control-feed', { enabled: false, customUrl: '' }],
          ['POST', '/api/control-feed/refresh', {}],
          ['POST', '/api/control-feed/dismiss', { id: 'motd:evil' }],
        ]) {
          const wr = await httpRaw(srv.port, {
            method: m,
            path: p,
            headers: tun.headers({ 'Content-Type': 'application/json' }),
            body,
          });
          assert.equal(wr.status, 403, `${profile} ${m} ${p} 应返 403，实际 ${wr.status}: ${wr.text}`);
          assertNoStore(wr, `${profile} ${m} ${p}`);
          assert.equal(wr.json?.ok, false);
          assert.equal(wr.json?.code, 'LOCAL_ONLY', `${profile} ${m} ${p} code 须为 LOCAL_ONLY，实际 ${wr.json?.code}`);
        }
      } finally {
        await srv.api('POST', '/api/tunnel/stop').catch(() => {});
      }
    }

    // 确认未被公网请求篡改
    const verifyPrefs = await srv.api('GET', '/api/prefs/control-feed');
    assert.equal(verifyPrefs.json.enabled, true);
    assert.equal(verifyPrefs.json.customUrl, SECRET_FEED_URL);
    assert.equal(verifyPrefs.json.hasTrustedPublicKey, true);
    const verifyFeed = await srv.api('GET', '/api/control-feed');
    assert.deepEqual(verifyFeed.json.dismissed.motd, []);
  } finally {
    await srv.stop();
  }
});

test('T11 [§3.2] 公网受限档下本机未填 customUrl 时 customUrlMasked 须为 false', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t11', enableFakeCloudflared: true });
  try {
    const tun = await srv.startTunnelAndLogin('standard', 'r377-empty', 'R377!Empty#2026', '203.0.113.78');
    try {
      const pubPrefs = await httpRaw(srv.port, {
        method: 'GET',
        path: '/api/prefs/control-feed',
        headers: tun.headers(),
      });
      assert.equal(pubPrefs.status, 200);
      assertNoStore(pubPrefs, '未填时公网偏好');
      assert.deepEqual(pubPrefs.json, {
        ok: true,
        enabled: false,
        customUrl: '',
        hasTrustedPublicKey: false,
        customUrlMasked: false,
      });
    } finally {
      await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    }
  } finally {
    await srv.stop();
  }
});

test('T12 [§1/§3.1/§3.3] 未配置态静置无轮询副作用，且保存公网源不阻塞请求线程', async () => {
  const srv = await startIsolatedServer({ tag: 'api-t12' });
  try {
    await sleep(600);
    const idleSnap = await srv.api('GET', '/api/control-feed');
    assert.equal(idleSnap.status, 200);
    assert.equal(idleSnap.json.lastFetchedAt, null);
    assert.equal(idleSnap.json.errorCode, null);
    assert.ok(idleSnap.json.status === 'unconfigured' || idleSnap.json.status === 'disabled');

    // 保存合法公网形式地址时后台异步拉取，PUT 本身须即时返回（不阻塞等待 5s 超时）
    const t0 = Date.now();
    const putRes = await srv.api('PUT', '/api/prefs/control-feed', {
      enabled: true,
      customUrl: TEST_FEED_URL,
    });
    const elapsed = Date.now() - t0;
    assert.equal(putRes.status, 200);
    assert.ok(elapsed < 2000, `PUT 保存应异步触发后台拉取而非阻塞，实际耗时 ${elapsed}ms`);

    const healthRes = await srv.api('GET', '/api/health');
    assert.equal(healthRes.status, 200, '配置后后端健康检查仍应正常');
  } finally {
    await srv.stop();
  }
});
