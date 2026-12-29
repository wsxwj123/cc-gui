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
  unquotedApiKey: 'r349_unquoted_key_quoted_apikey_77553311',
  unquotedClientSecret: 'r349_unquoted_key_quoted_csec_88664422',
  jsonApiKey: 'r349_quoted_json_apikey_99887766',
  clientSecret: 'r349_client_secret_value_55443322',
  xApiKey: 'r349_x_api_key_header_11223344',
  refreshToken: 'r349_refresh_token_secret_77665544',
  sessionToken: 'r349_session_token_secret_33221100',
  jwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJyMzQ5X2p3dF9zZWNyZXRfY2xhaW0ifQ.r349SignatureSecretTokenXYZ99',
  bearer: 'r349_bearer_oauth_secret_token_999888',
  cookieVal1: 'r349_cookie_sess_secret_alpha',
  cookieVal2: 'r349_cookie_csrf_secret_beta',
  prefixedCookieVal: 'r349_prefixed_cookie_token_664422',
  setCookieVal: 'r349_set_cookie_auth_secret_gamma',
  prefixedSetCookieVal: 'r349_prefixed_set_cookie_sess_997755',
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
    `api_key=${SECRETS.shortKey2}`,
    `api_key="${SECRETS.unquotedApiKey}"`,
    `client_secret="${SECRETS.unquotedClientSecret}"`,
    JSON.stringify({
      api_key: SECRETS.jsonApiKey,
      client_secret: SECRETS.clientSecret,
      'x-api-key': SECRETS.xApiKey,
      refresh_token: SECRETS.refreshToken,
      session_token: SECRETS.sessionToken,
      secret_key: SECRETS.shortKey2,
    }),
    `Authorization: Bearer ${SECRETS.bearer}`,
    `Authorization: Bearer ${SECRETS.shortKey1}`,
    `JWT=${SECRETS.jwt}`,
    `Cookie: sid=${SECRETS.cookieVal1}; csrf=${SECRETS.cookieVal2}`,
    `2026-12-29 [info] Cookie: auth_sid=${SECRETS.prefixedCookieVal}; csrf_tok=${SECRETS.cookieVal2}`,
    `Set-Cookie: auth=${SECRETS.setCookieVal}; Path=/; HttpOnly`,
    `2026-12-29 [warn] Set-Cookie: session_id=${SECRETS.prefixedSetCookieVal}; Path=/; HttpOnly`,
    `proxy=https://r349admin:${SECRETS.urlPass}@proxy.r349.local:8443/v1`,
    PEM_BLOCK,
    'valid_token_metrics: input_tokens=43210 output_tokens=9876 total_tokens=53086',
  ].join('\n');

  const paddingLine = 'diag_ok_line_metrics input_tokens=1280 output_tokens=320 status=healthy\n';
  const hugeDoctorOutput = `${sensitiveSpecimen}\n${paddingLine.repeat(9000)}`; // > 600 KiB
  assert.ok(Buffer.byteLength(hugeDoctorOutput, 'utf8') > 512 * 1024, '压测前置体检样本须 > 512 KiB');
  srv.setCliConfig({ doctorOutput: hugeDoctorOutput });

  await t.test('1) 先触发 POST /api/diagnostics/doctor，再校验本机 GET /api/diagnostics/bundle 合法 ≤256 KiB JSON、lastDoctor 非空、no-store 与双层零泄密', async () => {
    // 必须先真实调用公开端点 POST /api/diagnostics/doctor，避免 lastDoctor 为 null 导致空跑
    const doctorRes = await srv.api('POST', '/api/diagnostics/doctor', {}, { timeoutMs: 30_000 });
    assert.equal(
      doctorRes.status,
      200,
      `本机 POST /api/diagnostics/doctor 应返 200，实际 ${doctorRes.status}: ${doctorRes.text.slice(0, 300)}`,
    );

    const res = await srv.api('GET', '/api/diagnostics/bundle');
    assert.equal(res.status, 200, `本机 GET /api/diagnostics/bundle 应返 200，实际 ${res.status}: ${res.text.slice(0, 300)}`);

    const ct = String(res.headers.get('content-type') || '');
    assert.match(ct, /application\/json/i, `Content-Type 须为 application/json，实际 ${ct}`);
    assert.match(ct, /charset=utf-8/i, `Content-Type 须包含 charset=utf-8，实际 ${ct}`);

    const cc = String(res.headers.get('cache-control') || '');
    assert.match(cc, /no-store/i, `Cache-Control 须包含 no-store，实际 ${cc}`);

    const byteLen = res.buf.byteLength;
    assert.ok(byteLen > 0 && byteLen <= 256 * 1024, `诊断包 UTF-8 字节大小须严格 ≤ 256 KiB，实际 ${byteLen} bytes`);
    assert.ok(
      byteLen < Buffer.byteLength(hugeDoctorOutput, 'utf8'),
      `>512 KiB 体检样本须被裁剪收敛至远小于原体积（实际 ${byteLen} bytes）`,
    );

    assert.ok(res.json && typeof res.json === 'object' && !Array.isArray(res.json), '诊断包须严格可解析为顶层 JSON 对象');

    // 硬断言 lastDoctor 非空，确保体检原文真正进入脱敏与裁剪链路
    assert.ok(
      res.json.lastDoctor !== null && res.json.lastDoctor !== undefined,
      '触发 POST /api/diagnostics/doctor 后，诊断包 lastDoctor 必须非空（禁止为 null）',
    );
    const lastDoctorText = typeof res.json.lastDoctor === 'string'
      ? res.json.lastDoctor
      : JSON.stringify(res.json.lastDoctor);
    assert.ok(lastDoctorText.length > 0, 'lastDoctor 必须携带非空脱敏体检内容');

    // 全文零泄露扫描：全部敏感凭证（含无引号键+双引号值 KV、带日志前缀 Cookie/Set-Cookie、短密钥及前后缀片段、环境变量值、PEM、JWT、URL 账密与会话正文）均严禁出现
    assertNoSecrets(res.text, [
      SECRETS.apiKey,
      SECRETS.openaiKey,
      SECRETS.unquotedApiKey,
      SECRETS.unquotedClientSecret,
      SECRETS.jsonApiKey,
      SECRETS.clientSecret,
      SECRETS.xApiKey,
      SECRETS.refreshToken,
      SECRETS.sessionToken,
      SECRETS.jwt,
      SECRETS.bearer,
      SECRETS.cookieVal1,
      SECRETS.cookieVal2,
      SECRETS.prefixedCookieVal,
      SECRETS.setCookieVal,
      SECRETS.prefixedSetCookieVal,
      SECRETS.urlPass,
      SECRETS.pemBody,
      '-----BEGIN PRIVATE KEY-----',
      SECRETS.shortKey1,
      'sk-tiny',
      'tiny88',
      SECRETS.shortKey2,
      'tok987',
      '87654',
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

    // 校验结构化字段与数组类型保持（避免正则不匹配导致空跑）
    let checkedArrayFields = 0;
    const walkArraysAndTokens = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      for (const [k, v] of Object.entries(obj)) {
        if (
          /^(envKeys|envKeyNames|providers|providerSummary|requestTraces|recentTraces|traces|warnings|ruleWarnings|invalidSettings)$/i.test(k)
          && v !== undefined
          && v !== null
        ) {
          checkedArrayFields += 1;
          assert.ok(Array.isArray(v), `诊断包裁剪后字段 ${k} 须保持数组类型，实际 ${typeof v}`);
        }
        if (v && typeof v === 'object') walkArraysAndTokens(v);
      }
    };
    walkArraysAndTokens(res.json);
    assert.ok(checkedArrayFields > 0, '诊断包须至少命中并校验 1 个结构化数组字段');

    // 硬断言 lastDoctor 真实携带脱敏后的体检片段且合法 Token 统计数字未被误脱敏（杜绝条件空跑）
    assert.ok(
      lastDoctorText.includes('input_tokens') && lastDoctorText.includes('output_tokens'),
      `lastDoctor 必须携带体检原文中的合法 Token 统计行，实际: ${lastDoctorText.slice(0, 400)}`,
    );
    assert.ok(
      lastDoctorText.includes('43210') && lastDoctorText.includes('9876'),
      `合法 Token 统计数字（43210 / 9876）不得被脱敏规则误抹除，实际: ${lastDoctorText.slice(0, 500)}`,
    );

    // 若触发了 >256 KiB 裁剪，必须显式标记 truncated: true 且 truncationSummary 为非空对象
    if (res.json.truncated === true) {
      assert.ok(
        res.json.truncationSummary
          && typeof res.json.truncationSummary === 'object'
          && !Array.isArray(res.json.truncationSummary)
          && Object.keys(res.json.truncationSummary).length > 0,
        `发生裁剪（truncated=true）时 truncationSummary 须为非空对象，实际 ${JSON.stringify(res.json.truncationSummary)}`,
      );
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
