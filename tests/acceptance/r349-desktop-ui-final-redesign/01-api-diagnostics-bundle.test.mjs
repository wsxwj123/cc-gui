// r349-desktop-ui-final-redesign 纯黑盒 API 验收（一）：T23（覆盖 B23）
// 脱敏诊断包 .json 导出契约：字段白名单、10+ 类敏感凭证双层脱敏、合法 Token 计数保留、
// >512 KiB 压力裁剪至 ≤256 KiB（保持合法 JSON 与数组类型）、CLI 通道与非本机 403 LOCAL_ONLY
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import {
  startIsolatedServer,
  httpRaw,
  assertNoSecrets,
  assertSanitizedError,
} from './helpers/harness.mjs';

const SECRETS = {
  apiKey: 'sk-ant-api03-R349SecretApiKeyAlpha0123456789ABCDEF',
  openaiKey: 'sk-proj-R349OpenAiSecretKey9876543210ZYXWVU',
  jsonApiKey: 'r349_quoted_json_apikey_99887766',
  clientSecret: 'r349_client_secret_value_55443322',
  xApiKey: 'r349_x_api_key_header_11223344',
  refreshToken: 'r349_refresh_token_secret_77665544',
  sessionToken: 'r349_session_token_secret_33221100',
  jwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJyMzQ5X2p3dF9zZWNyZXRfY2xhaW0ifQ.r349SignatureSecretTokenXYZ99',
  bearer: 'r349_bearer_oauth_secret_token_999888',
  cookieVal1: 'r349_cookie_sess_secret_alpha',
  cookieVal2: 'r349_cookie_csrf_secret_beta',
  setCookieVal: 'r349_set_cookie_auth_secret_gamma',
  urlPass: 'SuperSecretUrlPass88',
  pemBody: 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDR349PEMSECRET',
  shortKey1: 'sk-tiny88',
  shortKey2: 'tok987654',
  envVal: 'R349_ENV_VALUE_MUST_NOT_LEAK_EVER',
  providerKey: 'sk-r349-custom-provider-secret-key-abcdef123456',
  chatBody: 'R349_CHAT_TRANSCRIPT_BODY_NEVER_EXPORT_IN_BUNDLE',
};

const PEM_BLOCK = [
  '-----BEGIN PRIVATE KEY-----',
  SECRETS.pemBody,
  'R349SECONDLINEOFPRIVATEKEYBLOCK1234567890ABCDEF',
  '-----END PRIVATE KEY-----',
].join('\n');

const srv = await startIsolatedServer({
  tag: 'api-diag-bundle',
  enableFakeCloudflared: true,
  initialSettings: {
    model: 'claude-sonnet-4-6',
    env: {
      ANTHROPIC_AUTH_TOKEN: SECRETS.apiKey,
      OPENAI_API_KEY: SECRETS.openaiKey,
      R349_DIAG_SENSITIVE_ENV: SECRETS.envVal,
      R349_SHORT_SECRET_ENV: SECRETS.shortKey1,
    },
  },
  initialMcpServers: {
    'r349-diag-mcp': {
      command: 'node',
      args: ['-e', 'process.exit(0)'],
      env: { MCP_SECRET_TOKEN: SECRETS.bearer },
    },
  },
});

after(async () => {
  await srv.stop();
});

test('T23 [B23] 脱敏诊断包 .json 双层脱敏、256 KiB 压测裁剪、合法 Token 计数保留、CLI 通道与非本机 403 LOCAL_ONLY', async (t) => {
  const ws = srv.createWorkspace('b23-diag', { initGit: true, inHome: true });
  srv.seedSession(ws, {
    title: 'B23含敏感正文与Token统计会话',
    turns: [
      {
        q: `包含敏感对话内容 ${SECRETS.chatBody}`,
        a: `回复正文同样含敏感内容 ${SECRETS.chatBody}`,
        usage: { input_tokens: 43210, output_tokens: 9876, cache_read_input_tokens: 12000, cache_creation_input_tokens: 500 },
      },
    ],
  });

  // 预置一个带明文密钥的自定义 Provider（通过公开接口，若接口支持）
  await srv.api('POST', '/api/custom-providers', {
    name: 'R349 Diag Provider',
    type: 'openai',
    baseURL: 'http://127.0.0.1:6739/v1',
    apiKey: SECRETS.providerKey,
    models: ['r349-diag-model'],
  }).catch(() => {});

  // 构造超过 512 KiB 且混杂全部 10+ 类敏感凭证与合法 Token 统计行的体检压力输出
  const sensitiveSpecimen = [
    `api_key=${SECRETS.apiKey}`,
    JSON.stringify({
      api_key: SECRETS.jsonApiKey,
      client_secret: SECRETS.clientSecret,
      'x-api-key': SECRETS.xApiKey,
      refresh_token: SECRETS.refreshToken,
      session_token: SECRETS.sessionToken,
      short_key: SECRETS.shortKey2,
    }),
    `Authorization: Bearer ${SECRETS.bearer}`,
    `JWT=${SECRETS.jwt}`,
    `Cookie: sid=${SECRETS.cookieVal1}; csrf=${SECRETS.cookieVal2}`,
    `Set-Cookie: auth=${SECRETS.setCookieVal}; Path=/; HttpOnly`,
    `proxy=https://r349admin:${SECRETS.urlPass}@proxy.r349.local:8443/v1`,
    PEM_BLOCK,
    'valid_token_metrics: input_tokens=43210 output_tokens=9876 total_tokens=53086',
  ].join('\n');

  const paddingLine = 'diag_ok_line_metrics input_tokens=1280 output_tokens=320 status=healthy\n';
  const hugeDoctorOutput = `${sensitiveSpecimen}\n${paddingLine.repeat(9000)}`; // > 600 KiB
  assert.ok(Buffer.byteLength(hugeDoctorOutput, 'utf8') > 512 * 1024, '压测前置体检样本须 > 512 KiB');
  srv.setCliConfig({ doctorOutput: hugeDoctorOutput });

  await t.test('1) 本机 GET /api/diagnostics/bundle 返回合法 ≤256 KiB JSON、强制 no-store 与双层零泄密', async () => {
    const res = await srv.api('GET', '/api/diagnostics/bundle');
    assert.equal(res.status, 200, `本机 GET /api/diagnostics/bundle 应返 200，实际 ${res.status}: ${res.text.slice(0, 300)}`);

    const ct = String(res.headers.get('content-type') || '');
    assert.match(ct, /application\/json/i, `Content-Type 须为 application/json，实际 ${ct}`);
    assert.match(ct, /charset=utf-8/i, `Content-Type 须包含 charset=utf-8，实际 ${ct}`);

    const cc = String(res.headers.get('cache-control') || '');
    assert.match(cc, /no-store/i, `Cache-Control 须包含 no-store，实际 ${cc}`);

    const byteLen = res.buf.byteLength;
    assert.ok(byteLen > 0 && byteLen <= 256 * 1024, `诊断包 UTF-8 字节大小须严格 ≤ 256 KiB，实际 ${byteLen} bytes`);

    assert.ok(res.json && typeof res.json === 'object' && !Array.isArray(res.json), '诊断包须严格可解析为顶层 JSON 对象');

    // 全文零泄露扫描：全部敏感凭证、短密钥明文、环境变量值、PEM、JWT、Cookie、URL 账密与会话正文均严禁出现
    assertNoSecrets(res.text, [
      SECRETS.apiKey,
      SECRETS.openaiKey,
      SECRETS.jsonApiKey,
      SECRETS.clientSecret,
      SECRETS.xApiKey,
      SECRETS.refreshToken,
      SECRETS.sessionToken,
      SECRETS.jwt,
      SECRETS.bearer,
      SECRETS.cookieVal1,
      SECRETS.cookieVal2,
      SECRETS.setCookieVal,
      SECRETS.urlPass,
      SECRETS.pemBody,
      '-----BEGIN PRIVATE KEY-----',
      SECRETS.shortKey1,
      SECRETS.shortKey2,
      SECRETS.envVal,
      SECRETS.providerKey,
      SECRETS.chatBody,
    ], 'GET /api/diagnostics/bundle');

    // 路径脱敏检查：家目录内路径须掩码为 ~，严禁暴露隔离 HOME 绝对路径或宿主机用户名
    assert.equal(res.text.includes(srv.home), false, '诊断包不得泄露隔离 HOME 绝对路径');
    const hostUser = os.userInfo().username;
    if (hostUser && hostUser.length >= 3) {
      assert.equal(res.text.includes(`/Users/${hostUser}`), false, '诊断包不得泄露宿主机用户名绝对路径');
    }

    // 环境变量仅保留键名（零值）
    assert.ok(
      res.text.includes('R349_DIAG_SENSITIVE_ENV'),
      '诊断包环境变量键名列表应保留已配置的键名 R349_DIAG_SENSITIVE_ENV（仅键名、零值）',
    );

    // 校验结构化字段与数组类型保持
    const walkArraysAndTokens = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      for (const [k, v] of Object.entries(obj)) {
        if (/^(envKeys|providers|requestTraces|traces)$/i.test(k) && v !== undefined && v !== null) {
          assert.ok(Array.isArray(v), `诊断包裁剪后字段 ${k} 须保持数组类型，实际 ${typeof v}`);
        }
        if (v && typeof v === 'object') walkArraysAndTokens(v);
      }
    };
    walkArraysAndTokens(res.json);

    // 若触发了 >256 KiB 裁剪，必须显式标记 truncated: true 与 truncationSummary
    if (res.json.truncated === true) {
      assert.ok(res.json.truncationSummary, '发生裁剪时须提供 truncationSummary 说明');
    }

    // 若包含体检原文，确认合法 Token 统计计数未被误抹除
    if (res.text.includes('input_tokens') || res.text.includes('output_tokens')) {
      assert.match(res.text, /43210|1280/, '合法 Token 统计数字不应被脱敏规则误抹除');
    }
  });

  await t.test('2) CLI 更新通道公开接口读写切换与非本机公网隧道访问 403 LOCAL_ONLY', async () => {
    // 本机合法切换通道
    const swNpm = await srv.api('PUT', '/api/claude-update-channel', { channel: 'npm' });
    assert.equal(swNpm.status, 200, `本机切换 CLI 通道为 npm 应返 200，实际 ${swNpm.status}: ${swNpm.text}`);
    const swNative = await srv.api('PUT', '/api/claude-update-channel', { channel: 'native' });
    assert.equal(swNative.status, 200, `本机切回 CLI 通道 native 应返 200，实际 ${swNative.status}: ${swNative.text}`);

    // 启动离线假 cloudflared 隧道，以已认证公网访客直调本机专属诊断包与通道切换端点 -> 统一 403 LOCAL_ONLY
    const tun = await srv.startTunnelAndLogin('standard', 'r349-b23-lo', 'R349!DiagGate#2026', '203.0.113.23');
    try {
      const remoteBundle = await httpRaw(srv.port, {
        method: 'GET',
        path: '/api/diagnostics/bundle',
        headers: tun.headers(),
      });
      assert.equal(remoteBundle.status, 403, `公网访问 /api/diagnostics/bundle 必须返 403，实际 ${remoteBundle.status}: ${remoteBundle.text}`);
      assert.equal(remoteBundle.json?.code, 'LOCAL_ONLY', `必须返 code=LOCAL_ONLY，实际 ${remoteBundle.text}`);
      assert.match(String(remoteBundle.headers['cache-control'] || ''), /no-store/i);
      assertSanitizedError(remoteBundle, srv.home, 'remote /api/diagnostics/bundle');

      const remoteChannel = await httpRaw(srv.port, {
        method: 'PUT',
        path: '/api/claude-update-channel',
        headers: tun.headers({ 'Content-Type': 'application/json' }),
        body: { channel: 'npm' },
      });
      assert.equal(remoteChannel.status, 403, `公网访问 PUT /api/claude-update-channel 必须返 403，实际 ${remoteChannel.status}: ${remoteChannel.text}`);
      assert.equal(remoteChannel.json?.code, 'LOCAL_ONLY');
    } finally {
      await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    }
  });
});
