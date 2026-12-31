#!/usr/bin/env node
// r349 M2 白盒单测：脱敏诊断包 .json（双层脱敏 + 6 级结构化合法 JSON 裁剪 <=256 KiB）
// + 非本机 403 LOCAL_ONLY + 公网受限跨端点防泄密加固（GET /api/settings、MCP、image-providers、RequestTrace、目录与工作区掩码）
// + useBoundaryDrag 双类白名单（17 标量键 + paneWeights 水填充钳位 0.12 + 历史 3 键迁移 + resetAllLayoutDims）。
// Run: node tests/unit/check-r349-diagnostics-bundle.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MAX_BUNDLE_BYTES,
  maskShortSecret,
  sanitizeDiagnosticText,
  redactStructuredSecrets,
  redactSettingsForTunnel,
  redactMcpPayloadForTunnel,
  maskProjectsForTunnel,
  serializeDiagnosticBundle,
  enforceBundleSizeCap,
  buildDiagnosticBundlePayload,
} from '../../server/utils/diagnostic-bundle.js';
import {
  isAbsoluteLocalOnlyEndpoint,
  isTunnelRestrictedLocalOnlyRead,
  evaluateManagedTunnelPolicy,
} from '../../server/services/local-only-gate.js';
import {
  STORAGE_KEY_LAYOUT_DIMS,
  LEGACY_DIM_KEYS,
  SCALAR_DIM_KEYS,
  clampPaneWeights,
  sanitizeLayoutDims,
  readLayoutDims,
  setLayoutDim,
  setPaneWeightsDim,
  resetAllLayoutDims,
} from '../../client/src/utils/layoutDims.js';
import { BUILTIN_BROWSER_UI_ENABLED } from '../../client/src/utils/layoutBudget.js';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
let pass = 0;
let fail = 0;

async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    fail += 1;
    console.error(`  ✗ ${name}\n      ${err?.stack || err}`);
  }
}

console.log('r349 M2 脱敏诊断包、公网跨端点防泄密与边界存储单测');

// 1. 源头短密钥脱敏
await check('1. maskShortSecret 对 <=12 字符短密钥零明文前后缀（恒为 ***），长密钥仅留末 4 位', () => {
  assert.equal(maskShortSecret(''), '***');
  assert.equal(maskShortSecret('abc'), '***');
  assert.equal(maskShortSecret('sk-short1234'), '***'); // 12 chars
  assert.equal(maskShortSecret('123456789012'), '***'); // 12 chars
  assert.equal(maskShortSecret('sk-ant-api03-abcdef1234567890WXYZ'), '***WXYZ');
  assert.equal(maskShortSecret(null), '***');
});

// 2. 第二层文本正则脱敏（多行 PEM、整行/多值 Cookie & Set-Cookie、带引号 JSON 密钥、JWT、Bearer/OAuth、已知前缀、URL 账密、家目录）
await check('2. sanitizeDiagnosticText 彻底清理多行 PEM/Cookie/Set-Cookie/带引号 JSON 密钥/JWT/Bearer/OAuth/URL 账密/短密钥/家目录', () => {
  const sampleHome = '/Users/secretuser';
  const pem = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEAsuperSecretKeyMaterialLine1',
    'superSecretKeyMaterialLine2==',
    '-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const raw = [
    pem,
    'Cookie: session_id=topsecret123; csrf=abc999',
    'Set-Cookie: cgui_token=hmacvalue999; HttpOnly; Secure',
    '{"api_key":"sk-live-secret-9999","client_secret":"myClientSecretVal","x-api-key":"xak-88888888","refresh_token":"rt_supersecret"}',
    `Authorization: Bearer ${jwt}`,
    'Authorization: OAuth oauth_token_secret_777',
    'https://alice:SuperPass99@relay.example.com/v1?access_token=qtok123456&foo=bar',
    'short key sk-abc123 and ghp_1234567890abcdef123456',
    `path: ${sampleHome}/.claude/settings.json`,
  ].join('\n');

  const out = sanitizeDiagnosticText(raw, { home: sampleHome, platform: 'darwin' });

  for (const leak of [
    'MIIEowIBAAKCAQEA',
    'superSecretKeyMaterialLine1',
    'topsecret123',
    'csrf=abc999',
    'hmacvalue999',
    'sk-live-secret-9999',
    'myClientSecretVal',
    'xak-88888888',
    'rt_supersecret',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    'oauth_token_secret_777',
    'SuperPass99',
    'qtok123456',
    'sk-abc123',
    'ghp_1234567890abcdef123456',
    '/Users/secretuser',
  ]) {
    assert.equal(out.includes(leak), false, `不应残留敏感明文: ${leak}\n输出:\n${out}`);
  }
  assert.ok(out.includes('~/.claude/settings.json'), '家目录路径应掩码为 ~ 相对路径');
});

// 3. 第一层结构化递归键名脱敏 + 合法 Token 统计计数豁免
await check('3. redactStructuredSecrets 递归脱敏敏感键，同时豁免 inputTokens/outputTokens 等合法统计键', () => {
  const input = {
    inputTokens: 12345,
    outputTokens: 6789,
    cacheReadTokens: 4000,
    cacheCreationTokens: 500,
    totalTokens: 23634,
    keyPoolCount: 3,
    maskedKeys: ['***WXYZ', 'sk-tiny1'],
    envKeyNames: ['ANTHROPIC_API_KEY', 'CUSTOM_URL'],
    apiKey: 'sk-ant-real-secret-key',
    nested: {
      refresh_token: 'rt-secret-value',
      cookie: ['sid=aaa', 'tok=bbb'],
      authorizationHeader: 'Bearer very-secret-token',
      safeNote: 'ok',
    },
  };
  const out = redactStructuredSecrets(input, { home: '/Users/alice', platform: 'darwin' });
  assert.equal(out.inputTokens, 12345);
  assert.equal(out.outputTokens, 6789);
  assert.equal(out.cacheReadTokens, 4000);
  assert.equal(out.cacheCreationTokens, 500);
  assert.equal(out.totalTokens, 23634);
  assert.equal(out.keyPoolCount, 3);
  assert.deepEqual(out.maskedKeys, ['***WXYZ', '***']);
  assert.deepEqual(out.envKeyNames, ['ANTHROPIC_API_KEY', 'CUSTOM_URL']);
  assert.equal(out.apiKey, '[REDACTED]');
  assert.equal(out.nested.refresh_token, '[REDACTED]');
  assert.equal(out.nested.cookie, '[REDACTED]');
  assert.equal(out.nested.authorizationHeader, '[REDACTED]');
  assert.equal(out.nested.safeNote, 'ok');
});

// 4. 6 级结构化合法 JSON 裁剪循环（>512 KiB 极端压力样例）
await check('4. enforceBundleSizeCap 对 >512 KiB 极端负载执行 6 级结构化裁剪：严格合法 JSON、<=256 KiB、truncated:true、数组类型不变', () => {
  const hugeTraces = Array.from({ length: 60 }, (_, idx) => ({
    id: `tr-${idx}`,
    ts: 1700000000000 + idx * 1000,
    protocol: 'anthropic',
    status: 'ok',
    inputTokens: 100 + idx,
    outputTokens: 50 + idx,
    detail: 'x'.repeat(12000), // 60 * 12KB = ~720 KB
  }));
  const hugeDoctor = {
    rawOutput: 'Diagnostics line\n'.repeat(40000), // ~680 KB
    warnings: Array.from({ length: 100 }, (_, i) => `warn-${i}`),
  };
  const hugeEnvNames = Array.from({ length: 500 }, (_, i) => `CUSTOM_ENV_VAR_${i}`);
  const hugeProviders = Array.from({ length: 100 }, (_, i) => ({
    id: `p-${i}`,
    name: `provider-${i}`,
    protocol: 'openai',
    keyPoolCount: 1,
    maskedKeys: ['***1234'],
  }));

  const bundle = buildDiagnosticBundlePayload({
    versions: { app: '0.2.508', node: 'v20.18.1', agentSdk: '^0.3.358' },
    paths: { configDir: '/Users/alice/.claude', guiDataDir: '/Users/alice/.claude-gui' },
    toolchain: { node: { available: true, version: '20.18.1', detail: 'z'.repeat(20000) } },
    providerSummary: hugeProviders,
    envKeyNames: hugeEnvNames,
    proxyHealth: { openai: { port: 8788, running: true } },
    recentTraces: hugeTraces,
    lastDoctor: hugeDoctor,
    home: '/Users/alice',
    platform: 'darwin',
  });

  const serialized = serializeDiagnosticBundle(bundle);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  assert.ok(bytes <= MAX_BUNDLE_BYTES, `裁剪后（含 2 空格缩进）体积 ${bytes} 不得超过 ${MAX_BUNDLE_BYTES}`);
  const reparsed = JSON.parse(serialized);
  assert.equal(reparsed.schemaVersion, 1);
  assert.equal(reparsed.redacted, true);
  assert.equal(reparsed.truncated, true);
  assert.ok(reparsed.truncationSummary && Object.keys(reparsed.truncationSummary).length > 0, 'truncationSummary 必须非空');
  assert.equal(Array.isArray(reparsed.recentTraces), true, 'recentTraces 必须保持数组类型');
  assert.equal(Array.isArray(reparsed.envKeyNames), true, 'envKeyNames 必须保持数组类型');
  assert.equal(Array.isArray(reparsed.providerSummary), true, 'providerSummary 必须保持数组类型');
  assert.equal(serialized.includes('/Users/alice'), false, '家目录必须被掩码');

  // R2 重要 #1 回归：紧凑 JSON ~220-240 KiB 但 2 空格美化缩进超 256 KiB 的结构化临界样本
  const borderlineInput = {
    schemaVersion: 1,
    exportedAt: '2026-12-29T00:00:00.000Z',
    redacted: true,
    truncated: false,
    truncationSummary: null,
    versions: { app: '0.3.349', node: 'v25.9.0' },
    paths: { configDir: '~/.claude' },
    toolchain: null,
    providerSummary: [],
    envKeyNames: Array.from({ length: 12000 }, (_, i) => `V${String(i).padStart(5, '0')}`),
    proxyHealth: {},
    recentTraces: Array.from({ length: 25 }, (_, i) => ({
      id: `t-${i}`,
      ts: 1700000000000 + i * 1000,
      protocol: 'anthropic',
      status: 'ok',
      inputTokens: 100 + i,
      outputTokens: 50 + i,
      steps: Array.from({ length: 100 }, (_, j) => ({ k: j, ok: true })),
    })),
    lastDoctor: null,
  };
  const compactBorderBytes = Buffer.byteLength(JSON.stringify(borderlineInput), 'utf8');
  const prettyBorderBytes = Buffer.byteLength(serializeDiagnosticBundle(borderlineInput), 'utf8');
  assert.ok(compactBorderBytes < MAX_BUNDLE_BYTES, `构造样本紧凑体积应 < 256 KiB，实测 ${compactBorderBytes}`);
  assert.ok(prettyBorderBytes > MAX_BUNDLE_BYTES, `构造样本缩进后应 > 256 KiB，实测 ${prettyBorderBytes}`);
  const cappedBorder = enforceBundleSizeCap(borderlineInput, MAX_BUNDLE_BYTES);
  const cappedBorderStr = serializeDiagnosticBundle(cappedBorder);
  const cappedBorderBytes = Buffer.byteLength(cappedBorderStr, 'utf8');
  assert.ok(cappedBorderBytes <= MAX_BUNDLE_BYTES, `缩进序列化后仍须 <= 256 KiB，实测 ${cappedBorderBytes}`);
  const cappedBorderParsed = JSON.parse(cappedBorderStr);
  assert.equal(cappedBorderParsed.truncated, true, '缩进超界临界样本裁剪后须标记 truncated: true');
  assert.ok(cappedBorderParsed.truncationSummary && Object.keys(cappedBorderParsed.truncationSummary).length > 0);

  // 第 6 级硬底线：哪怕传入极小 maxBytes 或超巨型 proxyHealth，也能回退最小合法骨架
  const extreme = enforceBundleSizeCap({
    exportedAt: '2026-12-29T00:00:00.000Z',
    versions: { app: '0.2.508' },
    paths: { configDir: '~/.claude' },
    proxyHealth: { blob: 'Q'.repeat(300 * 1024) },
    providerSummary: hugeProviders,
    envKeyNames: hugeEnvNames,
    recentTraces: hugeTraces,
    lastDoctor: 'D'.repeat(300 * 1024),
  }, MAX_BUNDLE_BYTES);
  const extremeJson = serializeDiagnosticBundle(extreme);
  assert.ok(Buffer.byteLength(extremeJson, 'utf8') <= MAX_BUNDLE_BYTES, '第 6 级骨架缩进体积必 <= 256 KiB');
  assert.equal(extreme.schemaVersion, 1);
  assert.equal(extreme.redacted, true);
  assert.equal(extreme.truncated, true);
  assert.equal(extreme.truncationSummary?.fallbackSkeleton, true);
});

// 5. 非本机 403 LOCAL_ONLY 与公网受限门禁精确校验
await check('5. local-only-gate 精确锁定 GET /api/diagnostics/bundle、PUT /api/claude-update-channel、image-providers 读与 RequestTrace 读为 403 LOCAL_ONLY', () => {
  assert.equal(isAbsoluteLocalOnlyEndpoint('GET', '/api/diagnostics/bundle'), true);
  assert.equal(isAbsoluteLocalOnlyEndpoint('HEAD', '/api/diagnostics/bundle'), true);
  assert.equal(isAbsoluteLocalOnlyEndpoint('PUT', '/api/claude-update-channel'), true);
  assert.equal(isAbsoluteLocalOnlyEndpoint('GET', '/api/diagnostics/request-traces'), true);
  assert.equal(isAbsoluteLocalOnlyEndpoint('GET', '/api/diagnostics/request-traces/export'), true);
  assert.equal(isAbsoluteLocalOnlyEndpoint('GET', '/api/diagnostics/traces'), true);
  assert.equal(isAbsoluteLocalOnlyEndpoint('GET', '/api/request-traces'), true);

  for (const p of ['/api/image-providers', '/api/image/providers', '/api/diagnostics/request-traces', '/api/diagnostics/traces', '/api/request-traces']) {
    assert.equal(isTunnelRestrictedLocalOnlyRead('GET', p), true, `${p} 应属公网受限 LOCAL_ONLY 读端点`);
    for (const prof of ['standard', 'readonly-approve']) {
      const v = evaluateManagedTunnelPolicy(prof, 'GET', p);
      assert.equal(v.allowed, false, `${prof} 下 ${p} 应拒绝`);
      assert.equal(v.code, 'LOCAL_ONLY', `${prof} 下 ${p} 应精确返回 LOCAL_ONLY`);
    }
  }
  // readonly-approve 下 GET /api/providers 与 GET /api/settings 维持 403 TUNNEL_SCOPE_RESTRICTED
  for (const p of ['/api/providers', '/api/settings']) {
    const v = evaluateManagedTunnelPolicy('readonly-approve', 'GET', p);
    assert.equal(v.allowed, false);
    assert.equal(v.code, 'TUNNEL_SCOPE_RESTRICTED');
  }
  // readonly-approve 允许只读 GET /api/about（路由层已掩码目录路径）
  assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'GET', '/api/about').allowed, true);
});

// 6. 公网受限跨端点脱敏：GET /api/settings、MCP env/headers、工作区路径掩码
await check('6. 公网受限跨端点脱敏：redactSettingsForTunnel / redactMcpPayloadForTunnel / maskProjectsForTunnel', () => {
  const s = redactSettingsForTunnel({
    model: 'claude-sonnet-4-6',
    env: {
      ANTHROPIC_API_KEY: 'sk-ant-real-secret-9999',
      MY_PROXY_PASS: 'secret-val',
    },
    apiKeyHelper: '/Users/alice/bin/helper.sh',
    permissions: { allow: ['Read(*)'] },
  }, { home: '/Users/alice', platform: 'darwin' });

  assert.equal(s.redactedForTunnel, true);
  assert.deepEqual(Object.keys(s.env), ['ANTHROPIC_API_KEY', 'MY_PROXY_PASS']);
  assert.equal(s.env.ANTHROPIC_API_KEY, '[REDACTED]');
  assert.equal(s.env.MY_PROXY_PASS, '[REDACTED]');
  assert.equal(s.apiKeyHelper, '[REDACTED]');
  assert.equal(s.model, 'claude-sonnet-4-6');
  assert.equal(JSON.stringify(s).includes('sk-ant-real-secret-9999'), false);
  assert.equal(JSON.stringify(s).includes('secret-val'), false);

  const mcpCfg = redactMcpPayloadForTunnel({
    name: 'demo-mcp',
    transport: 'http',
    env: { OPENAI_API_KEY: 'sk-secret-111', DEBUG: '1' },
    headers: { Authorization: 'Bearer super-secret', 'X-Api-Key': 'k-999' },
    installPath: '/Users/alice/.claude/plugins/demo',
  }, { home: '/Users/alice', platform: 'darwin' });
  assert.deepEqual(Object.keys(mcpCfg.env), ['OPENAI_API_KEY', 'DEBUG']);
  assert.equal(mcpCfg.env.OPENAI_API_KEY, '[REDACTED]');
  assert.equal(mcpCfg.env.DEBUG, '[REDACTED]');
  assert.deepEqual(Object.keys(mcpCfg.headers), ['Authorization', 'X-Api-Key']);
  assert.equal(mcpCfg.headers.Authorization, '[REDACTED]');
  assert.equal(mcpCfg.headers['X-Api-Key'], '[REDACTED]');
  assert.equal(mcpCfg.installPath, '~/.claude/plugins/demo');

  const projects = maskProjectsForTunnel([
    { hash: 'h1', path: '/Users/alice/Desktop/app', displayPath: '/Users/alice/Desktop/app', worktreeParentPath: '/Users/alice/Desktop/main' },
    { hash: 'h2', path: '/opt/shared/repo' },
  ], { home: '/Users/alice', platform: 'darwin' });
  assert.equal(projects[0].path, '~/Desktop/app');
  assert.equal(projects[0].worktreeParentPath, '~/Desktop/main');
  assert.equal(projects[1].path, '/opt/shared/repo');
});

// 7. 源码静态接线校验：SettingsPanel 收到 redactedForTunnel 禁写盘 + routes 已接线
await check('7. 路由与前端防回写接线核实', () => {
  const diagRoute = readFileSync(join(ROOT, 'server/routes/diagnostics.js'), 'utf8');
  assert.match(diagRoute, /router\.get\('\/diagnostics\/bundle'/);
  assert.match(diagRoute, /diagnostics-sanitized-/);
  assert.match(diagRoute, /Content-Disposition/);
  assert.match(diagRoute, /X-Content-Type-Options.*nosniff/);
  assert.match(diagRoute, /Cache-Control.*no-store/);
  const settingsRoute = readFileSync(join(ROOT, 'server/routes/settings.js'), 'utf8');
  assert.match(settingsRoute, /redactSettingsForTunnel\(/);
  const mcpRoute = readFileSync(join(ROOT, 'server/routes/mcp.js'), 'utf8');
  assert.match(mcpRoute, /redactMcpPayloadForTunnel\(/);
  const sessionsRoute = readFileSync(join(ROOT, 'server/routes/sessions.js'), 'utf8');
  assert.match(sessionsRoute, /maskProjectsForTunnel\(/);
  const settingsUi = readFileSync(join(ROOT, 'client/src/components/SettingsPanel.jsx'), 'utf8');
  assert.match(settingsUi, /redactedForTunnel/);
  assert.match(settingsUi, /公网受限模式/);
});

// 8. layoutDims.js 双类白名单、原型污染防御、水填充钳位 (0.12, 总和 === 1)、历史 3 键迁移与 resetAllLayoutDims
await check('8. layoutDims.js 双类白名单（17 标量键 + paneWeights 水填充 0.12）+ 原型污染防御 + 历史 3 键迁移与重置', () => {
  assert.equal(SCALAR_DIM_KEYS.length, 17, '标量白名单必须精确为 17 项');
  // 原型污染与非法项过滤
  const dirty = JSON.parse('{"__proto__":{"polluted":1},"constructor":{"x":1},"prototype":{"y":1},"leftW":9999,"rightW":-5,"unknownKey":123,"setModalW":1100,"paneWeights":{"2":[0.01,0.99],"3":[10,1,1],"6":[0.001,0.001,0.001,0.001,0.001,10],"7":[1,1,1,1,1,1,1],"__proto__":[0.5,0.5]}}');
  const clean = sanitizeLayoutDims(dirty);
  assert.equal(Object.getPrototypeOf(clean), null, '返回值须用 Object.create(null) 防原型污染');
  assert.equal(({}).polluted, undefined);
  assert.equal(clean.leftW, 420, '超上限应钳位到 max=420');
  assert.equal(clean.rightW, undefined, '非正数应丢弃');
  assert.equal(clean.unknownKey, undefined, '未知键应丢弃');
  assert.equal(clean.setModalW, 1100);
  assert.equal(clean.paneWeights['7'], undefined, '仅接受字面键 2..6');
  assert.equal(clean.paneWeights['2'][0], 0.12, '2 屏单屏下限 0.12');
  assert.equal(clean.paneWeights['2'][0] + clean.paneWeights['2'][1], 1, '2 屏权重总和精确 === 1');
  const w6 = clean.paneWeights['6'];
  assert.equal(w6.length, 6);
  for (let i = 0; i < 6; i += 1) assert.ok(w6[i] >= 0.12, `6 屏第 ${i} 项不得低于 0.12`);
  assert.equal(w6.reduce((a, b) => a + b, 0), 1, '6 屏权重总和精确 === 1');
  assert.equal(clampPaneWeights([0.5], 2), null, '错长数组应丢弃');
  assert.equal(clampPaneWeights([NaN, 1], 2), null, 'NaN 应丢弃');

  // 历史 3 键一次性迁移 + resetAllLayoutDims 清除全部 4 键
  const mem = new Map([
    ['cgui-sidebar-width', '310'],
    ['cgui-right-panel-width', '540'],
    ['cgui-pane-weights', JSON.stringify({ '2': [0.05, 0.95] })],
  ]);
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  const migrated = readLayoutDims(storage);
  assert.equal(migrated.leftW, 310);
  assert.equal(migrated.rightW, 540);
  assert.equal(migrated.paneWeights['2'][0], 0.12);
  assert.equal(migrated.paneWeights['2'][1], 0.88);
  assert.ok(mem.has(STORAGE_KEY_LAYOUT_DIMS), '迁移后写入唯一真源 cgui-layout-dims-v1');

  setLayoutDim('proseW', 840, storage);
  setPaneWeightsDim(3, [0.02, 0.02, 0.96], storage);
  const afterSet = readLayoutDims(storage);
  assert.equal(afterSet.proseW, 840);
  assert.equal(afterSet.paneWeights['3'][0], 0.12);
  assert.equal(afterSet.paneWeights['3'][1], 0.12);
  assert.equal(afterSet.paneWeights['3'].reduce((a, b) => a + b, 0), 1);

  resetAllLayoutDims(storage);
  assert.equal(mem.has(STORAGE_KEY_LAYOUT_DIMS), false, 'resetAllLayoutDims 须清除 cgui-layout-dims-v1');
  for (const legacyKey of LEGACY_DIM_KEYS) {
    assert.equal(mem.has(legacyKey), false, `resetAllLayoutDims 须同步清除历史键 ${legacyKey}`);
  }
});

// 9. 表 2 旧 7 键 1:1 映射 & 6 组设置项静态校验（按 BUILTIN_BROWSER_UI_ENABLED 门控 browser 项）
await check('9. SettingsPanel 6 大分组分类（含 BUILTIN_BROWSER_UI_ENABLED 门控）与表 2 旧 7 键映射完整性', () => {
  const src = readFileSync(join(ROOT, 'client/src/components/SettingsPanel.jsx'), 'utf8');
  const activeIds = [
    'general', 'appearance', 'notifications', 'shortcuts',
    'provider', 'usage', 'memory', 'agents',
    'extensions', ...(BUILTIN_BROWSER_UI_ENABLED ? ['browser'] : []), 'computer', 'automations',
    'permissions', 'hooks_git', 'runtime',
    'data', 'projects', 'about',
  ];
  for (const id of activeIds) {
    assert.ok(src.includes(`id: '${id}'`), `缺少设置分类 ID: ${id}`);
  }
  assert.ok(src.includes("id: 'browser'"), '源码中应保留 browser 分类定义以便一键恢复');
  assert.ok(src.includes('BUILTIN_BROWSER_UI_ENABLED'), 'SettingsPanel 应消费 BUILTIN_BROWSER_UI_ENABLED');
  for (const [oldKey, newKey] of [
    ['general', 'general'],
    ['session', 'memory'],
    ['permissions', 'permissions'],
    ['hooks', 'hooks_git'],
    ['network', 'automations'],
    ['env', 'runtime'],
    ['advanced', 'data'],
  ]) {
    assert.ok(src.includes(`${oldKey}: '${newKey}'`), `缺少表 2 旧键映射: ${oldKey} -> ${newKey}`);
  }
});

// 10. R2 安全审计回归：无引号键="双引号值"、带日志前缀 Cookie/Set-Cookie、移除宽泛 tokens 豁免
await check('10. R2 安全回归：无引号=双引号密钥、带日志前缀 Cookie/Set-Cookie 与 tokens 泛化键脱敏', () => {
  const textRaw = [
    'api_key="custom_secret_value_12345"',
    'client_secret="mySuperSecret98765"',
    'password="Hunter2!Pass"',
    'refresh_token="rt_custom_99887766"',
    '2026-12-29 [warn] Set-Cookie: session_id=SECRET_COOKIE_VAL; HttpOnly; Path=/',
    'HTTP Header Cookie: sid=SECRET_SID_456; role=admin',
  ].join('\n');
  const cleanText = sanitizeDiagnosticText(textRaw, { home: '/Users/alice', platform: 'darwin' });
  for (const leak of [
    'custom_secret_value_12345',
    'mySuperSecret98765',
    'Hunter2!Pass',
    'rt_custom_99887766',
    'SECRET_COOKIE_VAL',
    'SECRET_SID_456',
    'role=admin',
  ]) {
    assert.equal(cleanText.includes(leak), false, `R2 文本脱敏不应残留: ${leak}\n输出:\n${cleanText}`);
  }

  const structOut = redactStructuredSecrets({
    tokens: ['raw_oauth_token_plaintext'],
    input_tokens: 1200,
    output_tokens: 450,
    total_tokens: 1650,
    cache_read_input_tokens: 800,
    cache_creation_input_tokens: 200,
    inputTokens: 1200,
    outputTokens: 450,
  }, { home: '/Users/alice', platform: 'darwin' });
  assert.equal(structOut.tokens, '[REDACTED]', '泛化键 tokens 必须被脱敏，不得豁免');
  assert.equal(JSON.stringify(structOut).includes('raw_oauth_token_plaintext'), false);
  assert.equal(structOut.input_tokens, 1200);
  assert.equal(structOut.output_tokens, 450);
  assert.equal(structOut.total_tokens, 1650);
  assert.equal(structOut.cache_read_input_tokens, 800);
  assert.equal(structOut.cache_creation_input_tokens, 200);
  assert.equal(structOut.inputTokens, 1200);
  assert.equal(structOut.outputTokens, 450);
});

// 11. R2 安全回归：GET /api/mcp/:name/ping 公网受限 403 LOCAL_ONLY + 路由双保险 + 诊断序列化与 providers warning 掩码
await check('11. R2 安全回归：GET /api/mcp/:name/ping 403 LOCAL_ONLY、路由双保险与序列化/掩码接线', () => {
  assert.equal(isTunnelRestrictedLocalOnlyRead('GET', '/api/mcp/demo-server/ping'), true);
  assert.equal(isTunnelRestrictedLocalOnlyRead('HEAD', '/api/mcp/demo-server/ping'), true);
  for (const prof of ['standard', 'readonly-approve']) {
    const v = evaluateManagedTunnelPolicy(prof, 'GET', '/api/mcp/demo-server/ping');
    assert.equal(v.allowed, false, `${prof} 档下 GET /api/mcp/:name/ping 必须拒绝`);
    assert.equal(v.code, 'LOCAL_ONLY', `${prof} 档下 GET /api/mcp/:name/ping 须返回 LOCAL_ONLY`);
  }
  const mcpRoute = readFileSync(join(ROOT, 'server/routes/mcp.js'), 'utf8');
  assert.match(mcpRoute, /router\.get\('\/mcp\/:name\/ping'[\s\S]{0,220}isTunnelRestrictedRead\(req\)[\s\S]{0,160}LOCAL_ONLY/);
  const diagRoute = readFileSync(join(ROOT, 'server/routes/diagnostics.js'), 'utf8');
  assert.match(diagRoute, /serializeDiagnosticBundle\(payload\)/);
  const settingsRoute = readFileSync(join(ROOT, 'server/routes/settings.js'), 'utf8');
  assert.match(settingsRoute, /router\.get\('\/providers'[\s\S]{0,800}isTunnelRestrictedRead\(req\)[\s\S]{0,400}maskHomeInMessage/);
});

// 12. R2 安全回归：远端/公网 T2 皮肤脚本 Fail-Closed、启动串行化与设置受限写控件守卫
await check('12. R2 安全回归：T2 皮肤 Fail-Closed 门控与 App.jsx 启动串行化 + SettingsPanel 受限写封装', async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  try {
    const lsMap = new Map();
    const fakeLs = {
      getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
      setItem: (k, v) => lsMap.set(k, String(v)),
      removeItem: (k) => lsMap.delete(k),
    };
    const fakeWin = {
      location: { protocol: 'https:' },
      localStorage: fakeLs,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    };
    globalThis.localStorage = fakeLs;
    globalThis.window = fakeWin;
    globalThis.document = {
      head: { children: [], appendChild() {}, querySelector: () => null },
      documentElement: {
        getAttributeNames: () => [],
        getAttribute: () => null,
        setAttribute() {},
        removeAttribute() {},
        style: { setProperty() {}, removeProperty() {} },
      },
      querySelectorAll: () => [],
    };
    const { isRemoteSkinSession, loadT2 } = await import('../../client/src/utils/skins.js');
    // 1) /api/auth-status 未落定时（window.__cguiRemoteAuth 未定义）必须 Fail-Closed 阻断 T2
    assert.equal(isRemoteSkinSession(), true, 'auth-status 未落定前浏览器运行期须 Fail-Closed');
    const rPending = await loadT2('test-skin', { tier: 2 }, { 'skin.css': '', 'client.js': '' });
    assert.deepEqual(rPending, { loaded: false, reason: 'remote_disabled' });
    // 2) isLocal: false 时必须阻断 T2
    fakeWin.__cguiRemoteAuth = { isLocal: false, resolved: true };
    assert.equal(isRemoteSkinSession(), true);
    const rRemote = await loadT2('test-skin', { tier: 2 }, { 'skin.css': '', 'client.js': '' });
    assert.deepEqual(rRemote, { loaded: false, reason: 'remote_disabled' });
    // 3) 明确落定 isLocal: true 后才放行本机态判定
    fakeWin.__cguiRemoteAuth = { isLocal: true, resolved: true };
    assert.equal(isRemoteSkinSession(), false);
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevLs === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLs;
  }

  const appSrc = readFileSync(join(ROOT, 'client/src/App.jsx'), 'utf8');
  assert.match(appSrc, /fetch\('\/api\/auth-status'[\s\S]{0,1500}disposeT2\(\)[\s\S]{0,300}reconcileSkinOnBoot\(\);/);
  const settingsSrc = readFileSync(join(ROOT, 'client/src/components/SettingsPanel.jsx'), 'utf8');
  assert.match(settingsSrc, /function RestrictedWriteFieldset\(/);
  assert.match(settingsSrc, /export function ChatBackgroundCard\(\{ isLocal \} = \{\}\)/);
  const sceneSrc = readFileSync(join(ROOT, 'client/src/components/HomeSeasonalScene.jsx'), 'utf8');
  assert.match(sceneSrc, /VALID_SEASONS[\s\S]{0,200}VALID_TODS[\s\S]{0,200}VALID_WEATHERS/);
});

console.log(`\ncheck-r349-diagnostics-bundle: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
