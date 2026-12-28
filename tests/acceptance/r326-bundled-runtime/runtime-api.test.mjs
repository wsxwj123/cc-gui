// r326 内置核心运行环境 — 隔离后端 HTTP 接口、离线回退与安全边界黑盒验收测试（T17–T24）
// 端口严格限定在 6741–6769；临时 HOME/TMPDIR 落在 /private/var/tmp/cgui-r326-*；零内部模块导入。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  EXPECTED_TOOLCHAIN_KEYS,
  IS_WIN,
  createIsolatedServer,
  makeManifest,
  makeTempDir,
  removeDirSafe,
  sha256Hex,
  snapshotTree,
  writeJson,
} from './helpers/r326-harness.mjs';

function isInsideDir(targetPath, rootDir) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  try {
    const normTarget = path.resolve(targetPath);
    const normRoot = path.resolve(rootDir);
    const a = IS_WIN ? normTarget.toLowerCase() : normTarget;
    const b = IS_WIN ? normRoot.toLowerCase() : normRoot;
    return a === b || a.startsWith(b + path.sep);
  } catch {
    return false;
  }
}

function assertEnvCheckToolShape(name, entry) {
  assert.ok(entry && typeof entry === 'object' && !Array.isArray(entry), `toolchain.${name} 必须为对象`);
  for (const k of ['applicable', 'installed', 'version', 'source', 'bundled', 'emulated', 'resolvedPath']) {
    assert.equal(Object.prototype.hasOwnProperty.call(entry, k), true, `toolchain.${name} 缺少键 ${k}`);
  }
  assert.equal(typeof entry.applicable, 'boolean', `toolchain.${name}.applicable 须为布尔`);
  assert.equal(typeof entry.installed, 'boolean', `toolchain.${name}.installed 须为布尔`);
  assert.equal(typeof entry.bundled, 'boolean', `toolchain.${name}.bundled 须为布尔`);
  assert.equal(typeof entry.emulated, 'boolean', `toolchain.${name}.emulated 须为布尔`);
  assert.ok([null, 'bundled', 'system'].includes(entry.source), `toolchain.${name}.source 非法: ${entry.source}`);
  if (!entry.installed) {
    assert.equal(entry.source, null, `未安装项 toolchain.${name}.source 须为 null`);
    assert.equal(entry.bundled, false, `未安装项 toolchain.${name}.bundled 须为 false`);
    assert.equal(entry.resolvedPath, null, `未安装项 toolchain.${name}.resolvedPath 须为 null`);
  }
}

function assertDiagToolShape(name, entry) {
  assert.ok(entry && typeof entry === 'object' && !Array.isArray(entry), `diagnostics.toolchain.tools.${name} 必须为对象`);
  for (const k of ['applicable', 'present', 'version', 'license', 'emulated', 'valid', 'path', 'status']) {
    assert.equal(Object.prototype.hasOwnProperty.call(entry, k), true, `tools.${name} 缺少键 ${k}`);
  }
  assert.equal(typeof entry.applicable, 'boolean');
  assert.equal(typeof entry.present, 'boolean');
  assert.equal(typeof entry.emulated, 'boolean');
  assert.equal(typeof entry.valid, 'boolean');
  assert.ok(
    ['ready', 'missing', 'invalid', 'fallback_system', 'not_applicable'].includes(entry.status),
    `tools.${name}.status 非法: ${entry.status}`,
  );
}

// ============================================================================
// 一、GET /api/env-check 既有回归与新增 toolchain 契约（T17–T18）
// ============================================================================

test('T17 [回归·/api/env-check既有字段] 无运行时目录且无代理可启动并保留全部既有字段兼容', async () => {
  const inst = await createIsolatedServer('t17');
  try {
    const r = await inst.api('GET', '/api/env-check');
    assert.equal(r.status, 200, r.text);
    assert.ok(r.body && typeof r.body === 'object');
    for (const k of ['node', 'claude', 'git', 'npm', 'python', 'uv', 'platform']) {
      assert.equal(Object.prototype.hasOwnProperty.call(r.body, k), true, `既有字段 ${k} 缺失`);
    }
    assert.equal(typeof r.body.platform, 'string');
    assert.ok(r.body.node && typeof r.body.node === 'object', 'node 字段须为对象');
  } finally {
    await inst.stop();
  }
});

test('T18 [接口·/api/env-check新增toolchain] 精确5键结构、与顶层node一致、非win32 gitBash固定不可用、python不伪造内置', async () => {
  const inst = await createIsolatedServer('t18');
  try {
    const r = await inst.api('GET', '/api/env-check');
    assert.equal(r.status, 200, r.text);
    const tc = r.body?.toolchain;
    assert.ok(tc && typeof tc === 'object' && !Array.isArray(tc), 'GET /api/env-check 必须新增只读对象 toolchain');
    assert.deepEqual(Object.keys(tc).sort(), [...EXPECTED_TOOLCHAIN_KEYS].sort(), 'toolchain 必须恰好包含 5 个约定键');

    for (const key of EXPECTED_TOOLCHAIN_KEYS) {
      assertEnvCheckToolShape(key, tc[key]);
    }

    // 顶层 node 与 toolchain.node 严格一致，且锚定当前运行后端的 process.execPath
    const topNode = r.body.node;
    assert.equal(tc.node.installed, true, '运行后端时 toolchain.node.installed 必须为 true');
    assert.equal(tc.node.resolvedPath, process.execPath, 'toolchain.node.resolvedPath 必须锚定当前运行后端的 node');
    assert.equal(tc.node.bundled, false, '开发态系统 Node 启动时 bundled 必须为 false');
    assert.equal(tc.node.source, 'system', '开发态系统 Node 启动时 source 必须为 system');
    assert.equal(topNode.bundled, tc.node.bundled, '顶层 node.bundled 须与 toolchain.node.bundled 一致');
    assert.equal(topNode.source, tc.node.source, '顶层 node.source 须与 toolchain.node.source 一致');
    assert.equal(topNode.via, 'runtime', '非随包 Node 启动时顶层 node.via 须为 runtime');

    // 非 Windows 平台 gitBash 固定不可用对象
    if (!IS_WIN) {
      assert.deepEqual(tc.gitBash, {
        applicable: false,
        installed: false,
        version: null,
        source: null,
        bundled: false,
        emulated: false,
        resolvedPath: null,
      });
    }

    // 未内置独立 Python 解释器时不得伪造为 bundled
    assert.notEqual(r.body.python?.bundled, true, 'python 不得伪造为 bundled');
    assert.notEqual(r.body.python?.source, 'bundled', 'python 不得伪造为 source=bundled');
  } finally {
    await inst.stop();
  }
});

// ============================================================================
// 二、GET /api/diagnostics/local 既有回归与新增 toolchain 契约（T19–T20）
// ============================================================================

test('T19 [回归·/api/diagnostics/local] 纯本地只读、零子进程、零敏感env泄露且保留既有字段', async () => {
  const secretVal = 'sk-ant-r326-SECRET-NEVER-LEAK';
  const inst = await createIsolatedServer('t19', {
    workspaceName: '中文 空格 项目',
    extraEnv: { ANTHROPIC_API_KEY: secretVal, GITHUB_TOKEN: 'ghp_r326_SECRET' },
  });
  try {
    const snapClaude = snapshotTree(path.join(inst.home, '.claude'));
    const snapWs = snapshotTree(inst.ws);
    inst.clearCliLogs();

    const r = await inst.api('GET', `/api/diagnostics/local?cwd=${encodeURIComponent(inst.ws)}`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body?.ok, true);
    assert.ok(r.body?.configDir && typeof r.body.configDir === 'object');
    assert.ok(r.body?.broken && typeof r.body.broken === 'object');
    assert.equal(r.text.includes(secretVal), false, '不得泄露 ANTHROPIC_API_KEY 值');
    assert.equal(r.text.includes('ghp_r326_SECRET'), false, '不得泄露 GITHUB_TOKEN 值');
    assert.equal(r.text.includes('ANTHROPIC_API_KEY'), false, '不得泄露无关环境变量名');
    assert.deepEqual(snapshotTree(path.join(inst.home, '.claude')), snapClaude, '诊断必须只读不写盘');
    assert.deepEqual(snapshotTree(inst.ws), snapWs, '工作区必须只读不写盘');
    assert.deepEqual(inst.readCliLogs(), [], '诊断必须零外部 CLI 子进程');
  } finally {
    await inst.stop();
  }
});

test('T20 [接口·/api/diagnostics/local新增toolchain] 5键结构、状态非ready语义、主目录~脱敏', async () => {
  const inst = await createIsolatedServer('t20');
  try {
    inst.clearCliLogs();
    const r = await inst.api('GET', '/api/diagnostics/local');
    assert.equal(r.status, 200, r.text);
    const tc = r.body?.toolchain;
    assert.ok(tc && typeof tc === 'object' && !Array.isArray(tc), 'GET /api/diagnostics/local 必须新增 toolchain 对象');
    assert.equal(typeof tc.available, 'boolean', 'toolchain.available 须为布尔');
    assert.ok(tc.target === null || typeof tc.target === 'string', 'toolchain.target 须为字符串或 null');
    assert.ok(['ready', 'partial', 'missing', 'invalid'].includes(tc.status), `toolchain.status 非法: ${tc.status}`);
    assert.ok(tc.tools && typeof tc.tools === 'object' && !Array.isArray(tc.tools), 'toolchain.tools 须为对象');
    assert.deepEqual(Object.keys(tc.tools).sort(), [...EXPECTED_TOOLCHAIN_KEYS].sort(), 'tools 必须恰好包含 5 个约定键');

    for (const key of EXPECTED_TOOLCHAIN_KEYS) {
      assertDiagToolShape(key, tc.tools[key]);
      const p = tc.tools[key].path;
      if (typeof p === 'string' && p.length > 0) {
        assert.equal(p.includes(inst.home), false, `tools.${key}.path 若落在主目录下必须脱敏为 ~ 形态: ${p}`);
      }
    }

    // 非 Windows 平台 gitBash 固定形态
    if (!IS_WIN) {
      assert.equal(tc.tools.gitBash.applicable, false);
      assert.equal(tc.tools.gitBash.present, false);
      assert.equal(tc.tools.gitBash.valid, true);
      assert.equal(tc.tools.gitBash.status, 'not_applicable');
      assert.equal(tc.tools.gitBash.path, null);
    }

    // 当前测试用系统 Node 启动，绝不得报 ready；若目录存在则 tools.node.status 必为 fallback_system
    assert.notEqual(tc.status, 'ready', '后端未运行随包 Node 时 toolchain.status 不得报 ready');
    if (tc.available === true) {
      assert.equal(tc.tools.node.status, 'fallback_system', '有随包目录但运行系统 Node 时 tools.node.status 须为 fallback_system');
      assert.ok(typeof tc.tools.node.reason === 'string' && tc.tools.node.reason.length > 0, 'fallback_system 须附枚举 reason');
    } else {
      assert.equal(tc.status, 'missing', '无随包目录时 toolchain.status 须为 missing');
    }

    assert.deepEqual(inst.readCliLogs(), [], '诊断必须保持零子进程');
  } finally {
    await inst.stop();
  }
});

// ============================================================================
// 三、安全边界与跨平台验证（T21–T24）
// ============================================================================

test('T21 [安全·禁止环境变量覆写运行时根目录] 伪造环境变量指向假目录被完全忽略', async () => {
  const spoofRoot = makeTempDir('t21-spoof');
  const binDir = path.join(spoofRoot, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const fakeNode = path.join(binDir, IS_WIN ? 'node.exe' : 'node');
  const fakeContent = Buffer.from('#!/bin/sh\necho "99.99.99-spoofed"\n', 'utf8');
  fs.writeFileSync(fakeNode, fakeContent, { mode: 0o755 });
  writeJson(
    path.join(spoofRoot, 'manifest.json'),
    makeManifest({
      tools: { node: { version: '99.99.99-spoofed', license: 'MIT', emulated: false, entry: 'bin/node' } },
      files: [{ path: 'bin/node', size: fakeContent.length, sha256: sha256Hex(fakeContent), executable: true }],
    }),
  );

  const inst = await createIsolatedServer('t21', {
    extraEnv: {
      CGUI_BUNDLED_RUNTIME_DIR: spoofRoot,
      CC_GUI_BUNDLED_RUNTIME_DIR: spoofRoot,
      BUNDLED_RUNTIME_DIR: spoofRoot,
      CGUI_RUNTIME_DIR: spoofRoot,
      CGUI_TOOLCHAIN_DIR: spoofRoot,
    },
  });
  try {
    const envRes = await inst.api('GET', '/api/env-check');
    assert.equal(envRes.status, 200, envRes.text);
    const diagRes = await inst.api('GET', '/api/diagnostics/local');
    assert.equal(diagRes.status, 200, diagRes.text);

    assert.ok(envRes.body?.toolchain, 'env-check 必须返回 toolchain 对象以验证未被覆写');
    assert.ok(diagRes.body?.toolchain, 'diagnostics 必须返回 toolchain 对象以验证未被覆写');

    assert.equal(envRes.text.includes('99.99.99-spoofed'), false, 'env-check 不得采信环境变量覆写的假清单版本');
    assert.equal(envRes.text.includes(spoofRoot), false, 'env-check 不得采信环境变量覆写的假目录路径');
    assert.equal(diagRes.text.includes('99.99.99-spoofed'), false, 'diagnostics 不得采信环境变量覆写的假清单版本');
    assert.equal(diagRes.text.includes(spoofRoot), false, 'diagnostics 不得采信环境变量覆写的假目录路径');
    assert.equal(envRes.body.toolchain.node.bundled, false);
  } finally {
    await inst.stop();
    removeDirSafe(spoofRoot);
  }
});

test('T22 [安全·PATH污染与工作区同名劫持防御] 含空段/./../相对路径与工作区伪造可执行文件绝不命中', async () => {
  const hijackedNames = ['node', 'uv', 'rg', 'cloudflared', 'git'];
  const inheritedPath = process.env.PATH || process.env.Path || '';
  const inst = await createIsolatedServer('t22', {
    // 将 worktree 根目录（服务端 process.cwd()）及常见污染段前置注入 PATH
    customPath: ['', '.', '..', 'relative/dir', path.join(path.sep, 'nonexistent-r326'), inheritedPath].join(path.delimiter),
  });
  try {
    // 在隔离工作区 inst.ws 内植入同名伪造可执行文件
    for (const name of hijackedNames) {
      const f = path.join(inst.ws, name);
      fs.writeFileSync(f, '#!/bin/sh\necho "HIJACKED"\n', { mode: 0o755 });
    }
    const r = await inst.api('GET', '/api/env-check');
    assert.equal(r.status, 200, r.text);
    assert.ok(r.body?.toolchain, 'env-check 必须返回 toolchain 以校验各受管工具解析路径');

    for (const key of ['node', 'uv', 'rg', 'cloudflared']) {
      const rp = r.body.toolchain[key]?.resolvedPath;
      assert.equal(isInsideDir(rp, inst.ws), false, `toolchain.${key} 绝不可命中工作区伪造文件: ${rp}`);
    }
    assert.equal(isInsideDir(r.body.git?.path, inst.ws), false, `git 绝不可命中工作区伪造文件: ${r.body.git?.path}`);
    assert.equal(r.body.toolchain.node.resolvedPath, process.execPath, 'node 必须锚定当前运行可执行文件');
  } finally {
    await inst.stop();
  }
});

test('T23 [Windows-only] 真实NTFS Junction/重解析点、.zip扩展属性、CLAUDE_CODE_GIT_BASH_PATH与NSIS安装器', (t) => {
  if (!IS_WIN) {
    t.skip('Windows-only: 真实 NTFS Junction/重解析点、Windows .zip 属性位、CLAUDE_CODE_GIT_BASH_PATH 优先级与 NSIS 抑制弹窗仅在 win32 实机执行');
    return;
  }
  // win32 实机补充验证入口
  assert.fail('Windows 实机用例待在 win32 CI/宿主上启用对应 Junction/PortableGit/NSIS 校验');
});

test('T24 [跨平台·离线受限PATH与双接口状态一致性] 极简PATH无外网可秒回且env-check与diagnostics不矛盾', async () => {
  const inst = await createIsolatedServer('t24', {
    stripPathToNodeOnly: true,
    noFakeCli: true,
    extraEnv: {
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
    },
  });
  try {
    const t0 = Date.now();
    const envRes = await inst.api('GET', '/api/env-check', { timeoutMs: 8_000 });
    const diagRes = await inst.api('GET', '/api/diagnostics/local', { timeoutMs: 8_000 });
    const elapsedMs = Date.now() - t0;

    assert.equal(envRes.status, 200, envRes.text);
    assert.equal(diagRes.status, 200, diagRes.text);
    assert.ok(elapsedMs < 8_000, `离线极简 PATH 下接口响应超时: ${elapsedMs}ms`);

    const envTc = envRes.body?.toolchain;
    const diagTc = diagRes.body?.toolchain;
    assert.ok(envTc && diagTc, '双接口均必须返回 toolchain 对象以验证一致性');

    // 关键一致性不变式：严禁出现 env-check 报 source=system 而 diagnostics 报 status=ready
    if (envTc.node.source === 'system' || envTc.node.bundled === false) {
      assert.notEqual(diagTc.status, 'ready', 'env-check 报 system 时 diagnostics.toolchain.status 绝不得报 ready');
      assert.notEqual(diagTc.tools.node.status, 'ready', 'env-check 报 system 时 diagnostics.tools.node.status 绝不得报 ready');
    }
    if (diagTc.status === 'partial') {
      assert.notEqual(envTc.node.bundled, true, 'partial 降级产物不得声称完整随包启用');
    }
  } finally {
    await inst.stop();
  }
});
