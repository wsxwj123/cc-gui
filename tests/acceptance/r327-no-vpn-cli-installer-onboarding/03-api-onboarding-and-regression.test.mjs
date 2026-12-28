// r327 黑盒验收 · 首启开箱向导接口、官方登录脚本安全与既有接口回归守卫（T17–T23）
// 依据：.devflow/r327-no-vpn-cli-installer-onboarding-接口.md §4 / §5 / §7
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createMirrorStub,
  installFakeOpenInterceptor,
  installFakeSystemClaude,
  makeRunDir,
  rmDirSafe,
  sleep,
  startIsolatedServer,
} from './helpers/r327-harness.mjs';
import { buildValidNpmTarball } from './helpers/tar-fixtures.mjs';

function assertNoStore(headers, label) {
  const cc = String(headers['cache-control'] || headers['Cache-Control'] || '').toLowerCase();
  assert.ok(cc.includes('no-store'), `${label} 须带 Cache-Control: no-store，实际: ${cc || '(缺失)'}`);
}

test('T17 [正常主路径·新用户与已装 CLI 用户首启状态判定] shouldShow 与 recommendedStep 精确映射', async () => {
  // 1. 全新空用户：无 CLI 且无 Provider -> step 1
  const runDir1 = makeRunDir('t17-new');
  const srv1 = await startIsolatedServer({ tag: 't17-new', existingRunDir: runDir1, includeSystemPath: false });
  try {
    const r = await srv1.api('GET', '/api/onboarding/status');
    assert.equal(r.status, 200, `GET /api/onboarding/status 应返 200，实际 ${r.status}`);
    assertNoStore(r.headers, 'GET /api/onboarding/status');
    assert.equal(r.json?.ok, true);
    assert.equal(r.json.shouldShow, true);
    assert.equal(r.json.recommendedStep, 1);
    assert.equal(r.json.localInstallAllowed, true);
    assert.equal(r.json.cliReady, false);
    assert.equal(r.json.providerConfigured, false);
    assert.equal(r.json.completed, false);
    assert.equal(r.json.dismissed, false);
  } finally {
    await srv1.stop({ cleanupDir: false });
    rmDirSafe(runDir1);
  }

  // 2. 已装系统 CLI 但未配平台 -> step 2
  const runDir2 = makeRunDir('t17-cli');
  const sysBin = path.join(runDir2, 'sys-cli');
  installFakeSystemClaude(sysBin, '2.1.300');
  const srv2 = await startIsolatedServer({
    tag: 't17-cli', existingRunDir: runDir2, fakePathDirs: [sysBin], includeSystemPath: false,
  });
  try {
    const r = await srv2.api('GET', '/api/onboarding/status');
    assert.equal(r.status, 200);
    assert.equal(r.json.cliReady, true);
    assert.equal(r.json.providerConfigured, false);
    assert.equal(r.json.shouldShow, true);
    assert.equal(r.json.recommendedStep, 2, '已装 CLI 未配平台应直达步骤 2');
  } finally {
    await srv2.stop({ cleanupDir: false });
    rmDirSafe(runDir2);
  }
});

test('T18 [反向·老用户零打扰不变式与零明文泄露] 自定义 Provider、settings 凭据、云路由与进程 env 均抑制弹窗', async () => {
  const cases = [
    {
      label: '自定义 Provider',
      secret: 'sk-r327-custom-SECRET-111',
      setup: async (srv) => {
        const cr = await srv.api('POST', '/api/custom-providers', {
          name: 'DeepSeek 测试', type: 'openai', baseURL: 'https://api.deepseek.com/v1',
          apiKey: 'sk-r327-custom-SECRET-111', models: ['deepseek-chat'],
        });
        assert.ok(cr.status >= 200 && cr.status < 300, `创建自定义 Provider 失败: ${cr.status} ${cr.text}`);
      },
    },
    {
      label: 'settings apiKeyHelper',
      secret: 'helper-secret-token-222',
      setup: async (_srv, runDir) => {
        fs.writeFileSync(
          path.join(runDir, 'home', '.claude', 'settings.json'),
          JSON.stringify({ apiKeyHelper: '/usr/bin/echo helper-secret-token-222' }),
        );
      },
    },
    {
      label: 'settings Bedrock 云路由',
      secret: 'AWS_BEDROCK_MARKER',
      setup: async (_srv, runDir) => {
        fs.writeFileSync(
          path.join(runDir, 'home', '.claude', 'settings.json'),
          JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1' } }),
        );
      },
    },
    {
      label: '进程 ANTHROPIC_API_KEY',
      secret: 'sk-r327-env-SECRET-333',
      extraEnv: { ANTHROPIC_API_KEY: 'sk-r327-env-SECRET-333' },
    },
  ];

  for (const c of cases) {
    const runDir = makeRunDir('t18');
    const sysBin = path.join(runDir, 'sys-cli');
    installFakeSystemClaude(sysBin, '2.1.300');
    if (c.setup && c.label.startsWith('settings')) {
      await c.setup(null, runDir);
    }
    const srv = await startIsolatedServer({
      tag: 't18',
      existingRunDir: runDir,
      fakePathDirs: [sysBin],
      includeSystemPath: false,
      extraEnv: c.extraEnv || {},
    });
    try {
      if (c.setup && !c.label.startsWith('settings')) {
        await c.setup(srv, runDir);
      }
      const r = await srv.api('GET', '/api/onboarding/status');
      assert.equal(r.status, 200, `[${c.label}] 应返 200，实际 ${r.status}`);
      assert.ok(r.json && typeof r.json === 'object', `[${c.label}] 响应须为 JSON（避免 SPA HTML 兜底），实际: ${r.text.slice(0, 120)}`);
      assert.equal(r.json.cliReady, true, `[${c.label}] cliReady 须为 true`);
      assert.equal(r.json.providerConfigured, true, `[${c.label}] providerConfigured 须为 true`);
      assert.equal(r.json.shouldShow, false, `[${c.label}] 老用户 shouldShow 恒为 false`);
      assert.equal(r.text.includes(c.secret), false, `[${c.label}] 绝不得明文回显密钥/凭据`);
    } finally {
      await srv.stop({ cleanupDir: false });
      rmDirSafe(runDir);
    }
  }
});

test('T19 [边界·跳过/完成/重置持久化与跨重启生效] dismiss 默认语义与状态落盘', async () => {
  const runDir = makeRunDir('t19');
  let srv = await startIsolatedServer({ tag: 't19', existingRunDir: runDir, includeSystemPath: false });
  try {
    // 缺省 body 默认 dismiss
    const d1 = await srv.api('POST', '/api/onboarding/dismiss', {});
    assert.equal(d1.status, 200, `dismiss 应返 200，实际 ${d1.status}`);
    assert.equal(d1.json.ok, true);
    assert.equal(d1.json.dismissed, true);
    assert.equal(d1.json.completed, false);

    const s1 = await srv.api('GET', '/api/onboarding/status');
    assert.equal(s1.json.dismissed, true);
    assert.equal(s1.json.shouldShow, false);

    // 重启复用相同 HOME，跳过态必须保留
    await srv.stop({ cleanupDir: false });
    srv = await startIsolatedServer({ tag: 't19-r', existingRunDir: runDir, includeSystemPath: false });
    const sAfter = await srv.api('GET', '/api/onboarding/status');
    assert.equal(sAfter.status, 200);
    assert.equal(sAfter.json.dismissed, true, '重启后 dismissed 必须持久化保留');
    assert.equal(sAfter.json.shouldShow, false);

    // reset 恢复
    const dReset = await srv.api('POST', '/api/onboarding/dismiss', { mode: 'reset' });
    assert.equal(dReset.status, 200);
    assert.equal(dReset.json.dismissed, false);
    assert.equal(dReset.json.completed, false);
    const sReset = await srv.api('GET', '/api/onboarding/status');
    assert.equal(sReset.json.shouldShow, true);

    // complete 标记完成
    const dDone = await srv.api('POST', '/api/onboarding/dismiss', { mode: 'complete' });
    assert.equal(dDone.status, 200);
    assert.equal(dDone.json.completed, true);
    const sDone = await srv.api('GET', '/api/onboarding/status');
    assert.equal(sDone.json.shouldShow, false);
  } finally {
    await srv.stop({ cleanupDir: false });
    rmDirSafe(runDir);
  }
});

test('T20 [反向+正常·官方登录前置 409、非法参数 400 与终端脚本环境变量清洗/自清理]', async () => {
  // 1. 无 CLI -> 409 CLI_NOT_INSTALLED
  const runDir1 = makeRunDir('t20-no-cli');
  const srv1 = await startIsolatedServer({ tag: 't20-no-cli', existingRunDir: runDir1, includeSystemPath: false });
  try {
    const r = await srv1.api('POST', '/api/onboarding/launch-official-login', {});
    assert.equal(r.status, 409, `无 CLI 启动官方登录应返 409，实际 ${r.status}`);
    assert.equal(r.json?.code, 'CLI_NOT_INSTALLED');
  } finally {
    await srv1.stop({ cleanupDir: false });
    rmDirSafe(runDir1);
  }

  // 2. 有 CLI：非法非空字段 -> 400；正常请求拦截脚本验证 unset 第三方与云路由 + 自清理
  const runDir2 = makeRunDir('t20-cli');
  const sysBin = path.join(runDir2, 'sys-cli');
  const openBin = path.join(runDir2, 'open-bin');
  const captureDir = path.join(runDir2, 'open-capture');
  installFakeSystemClaude(sysBin, '2.1.300');
  installFakeOpenInterceptor(openBin, captureDir);

  const srv2 = await startIsolatedServer({
    tag: 't20-cli',
    existingRunDir: runDir2,
    fakePathDirs: [openBin, sysBin],
    includeSystemPath: false,
    extraEnv: {
      ANTHROPIC_API_KEY: 'sk-dirty-3rdparty',
      ANTHROPIC_BASE_URL: 'https://dirty.example/v1',
      CLAUDE_CODE_USE_BEDROCK: '1',
    },
  });
  try {
    const rBad = await srv2.api('POST', '/api/onboarding/launch-official-login', { cmd: 'whoami' });
    assert.equal(rBad.status, 400, `传入非法自定义字段应返 400，实际 ${rBad.status}`);
    assert.equal(rBad.json?.code, 'INVALID_INPUT');

    const rOk = await srv2.api('POST', '/api/onboarding/launch-official-login', {});
    assert.equal(rOk.status, 200, `正常启动官方登录应返 200，实际 ${rOk.status}: ${rOk.text}`);
    assert.equal(rOk.json.ok, true);
    assert.equal(rOk.json.launched, true);

    await sleep(400);
    const scripts = fs.readdirSync(captureDir).filter((f) => f.startsWith('script-'));
    assert.ok(scripts.length >= 1, '应通过终端拉起登录启动脚本');
    const content = fs.readFileSync(path.join(captureDir, scripts[0]), 'utf8');
    assert.ok(content.includes('unset') && content.includes('ANTHROPIC_API_KEY'), '启动脚本内须清除 ANTHROPIC_API_KEY');
    assert.ok(content.includes('ANTHROPIC_BASE_URL'), '启动脚本内须清除 ANTHROPIC_BASE_URL');
    assert.ok(content.includes('CLAUDE_CODE_USE_BEDROCK'), '启动脚本内须清除 CLAUDE_CODE_USE_BEDROCK');
    assert.ok(/rm\s+-f/.test(content), '启动脚本退出后须自动清理自身');
  } finally {
    await srv2.stop({ cleanupDir: false });
    rmDirSafe(runDir2);
  }
});

test('T21 [回归·既有 /api/claude-installs、/api/env-check、/api/cli-check 与 /api/claude-version-check 增量兼容]', async () => {
  const runDir = makeRunDir('t21');
  const stub = await createMirrorStub(runDir);
  const srv = await startIsolatedServer({ tag: 't21', existingRunDir: runDir, stub, includeSystemPath: false });
  try {
    // 装前既有接口正常 200
    for (const p of ['/api/claude-installs', '/api/env-check', '/api/cli-check', '/api/claude-version-check']) {
      const r = await srv.api('GET', p);
      assert.equal(r.status, 200, `既有接口 ${p} 应保持 200，实际 ${r.status}`);
    }

    // 托管安装并激活 2.1.358
    const tar = buildValidNpmTarball(stub.binDir, { version: '2.1.358' });
    stub.setChannel('npmmirror', { status: 200, version: '2.1.358', tarball: tar });
    const inst = await srv.api('POST', '/api/cli-installer/install', { source: 'npmmirror', version: '2.1.358', activate: true });
    assert.equal(inst.status, 202, `install 应返 202，实际 ${inst.status}`);
    const sse = srv.sse(`/api/cli-installer/stream?jobId=${encodeURIComponent(inst.json.jobId)}`);
    try { await sse.waitForEvent('done', 15_000); } finally { sse.close(); }

    // 装后即时生效（无需重启）
    const installs = await srv.api('GET', '/api/claude-installs');
    const managedEntry = (installs.json.installs || []).find((x) => x.method === 'managed' || x.managed === true);
    assert.ok(managedEntry, 'GET /api/claude-installs 必须包含托管安装条目');
    assert.equal(managedEntry.source, 'managed');
    assert.equal(managedEntry.managed, true);
    assert.equal(managedEntry.mirrorSource, 'npmmirror');

    const envRes = await srv.api('GET', '/api/env-check');
    assert.equal(envRes.json.claude?.method, 'managed');
    assert.equal(envRes.json.claude?.source, 'managed');
    assert.equal(envRes.json.claude?.managed, true);

    const cliCheck = await srv.api('GET', '/api/cli-check');
    assert.equal(cliCheck.json.installed, true, 'GET /api/cli-check 装完后须立刻识别 installed:true');

    const verCheck = await srv.api('GET', '/api/claude-version-check');
    assert.equal(verCheck.json.installed, true);
    assert.ok(String(verCheck.json.version || '').includes('2.1.358'), `版本应含 2.1.358，实际 ${verCheck.json.version}`);

    // 卸载后立刻更新为未安装
    const del = await srv.api('DELETE', '/api/cli-installer/managed', {});
    assert.equal(del.status, 200);
    const cliAfter = await srv.api('GET', '/api/cli-check');
    assert.equal(cliAfter.json.installed, false, '卸载后 GET /api/cli-check 须立刻反映未安装');
  } finally {
    await srv.stop({ cleanupDir: false });
    await stub.close();
    rmDirSafe(runDir);
  }
});

test('T22 [回归·PUT /api/claude-active 兼容与失效手动覆盖识别]', async () => {
  const runDir = makeRunDir('t22');
  const sysBin = path.join(runDir, 'sys-cli');
  const sysClaude = installFakeSystemClaude(sysBin, '2.1.300');
  const srv = await startIsolatedServer({
    tag: 't22', existingRunDir: runDir, fakePathDirs: [sysBin], includeSystemPath: false,
  });
  try {
    // 1. 经公开接口配置手动覆盖路径后移除该二进制 -> overrideDead:true（纯黑盒，不写私有配置文件）
    const vanishedBinDir = path.join(runDir, 'vanished-cli');
    const vanishedClaude = installFakeSystemClaude(vanishedBinDir, '2.1.299');
    const rSetDead = await srv.api('PUT', '/api/claude-active', { path: vanishedClaude });
    assert.equal(rSetDead.status, 200, `前置配置临时手动覆盖应返 200，实际 ${rSetDead.status}: ${rSetDead.text}`);
    fs.unlinkSync(vanishedClaude);
    const instDead = await srv.api('GET', '/api/claude-installs');
    assert.equal(instDead.status, 200);
    assert.equal(instDead.json.overrideDead, true);

    // 2. 切换为有效系统 CLI -> overrideDead:false
    const rSys = await srv.api('PUT', '/api/claude-active', { path: sysClaude });
    assert.equal(rSys.status, 200, `PUT /api/claude-active(有效系统路径) 应返 200，实际 ${rSys.status}: ${rSys.text}`);
    const instSys = await srv.api('GET', '/api/claude-installs');
    assert.equal(instSys.json.overrideDead, false);

    // 3. 传空串清空手动覆盖
    const rClr = await srv.api('PUT', '/api/claude-active', { path: '' });
    assert.equal(rClr.status, 200, `PUT /api/claude-active(清空) 应返 200，实际 ${rClr.status}: ${rClr.text}`);
    const instClr = await srv.api('GET', '/api/claude-installs');
    assert.equal(instClr.status, 200);
    assert.equal(instClr.json.overrideDead, false);
  } finally {
    await srv.stop({ cleanupDir: false });
    rmDirSafe(runDir);
  }
});

test('T23 [回归·既有 POST /api/claude-install 与 POST /api/env-check/install 向后兼容]', async () => {
  const runDir = makeRunDir('t23');
  const openBin = path.join(runDir, 'open-bin');
  const captureDir = path.join(runDir, 'open-capture');
  installFakeOpenInterceptor(openBin, captureDir);
  const srv = await startIsolatedServer({
    tag: 't23', existingRunDir: runDir, fakePathDirs: [openBin], includeSystemPath: false,
  });
  try {
    const rNpm = await srv.api('POST', '/api/claude-install', { method: 'npm' });
    assert.equal(rNpm.status, 200, `既有 POST /api/claude-install(npm) 应返 200，实际 ${rNpm.status}: ${rNpm.text}`);
    assert.equal(rNpm.json?.ok, true);

    const rNative = await srv.api('POST', '/api/claude-install', { method: 'native' });
    assert.equal(rNative.status, 200, `既有 POST /api/claude-install(native) 应返 200，实际 ${rNative.status}: ${rNative.text}`);
    assert.equal(rNative.json?.ok, true);

    const rNode = await srv.api('POST', '/api/env-check/install', { target: 'node' });
    assert.equal(rNode.status, 200, `既有 POST /api/env-check/install(node) 应返 200，实际 ${rNode.status}: ${rNode.text}`);
    assert.equal(rNode.json?.ok, true);
  } finally {
    await srv.stop({ cleanupDir: false });
    rmDirSafe(runDir);
  }
});
