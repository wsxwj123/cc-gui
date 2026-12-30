#!/usr/bin/env node
// r360-mcp-installer-hardening 白盒单元测试（覆盖随包包装脚本与坏包 PATH 降级、单源清单与校验、
// 零外网代理探针/清理/脱敏/NO_PROXY/私服保护/国内镜像策略、Windows 原生执行与 cmd.exe 防注入、
// 双引号无损转义往返与 OAuth 精确判定）。
// Run: node tests/unit/check-r360-mcp-installer-hardening.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

import {
  collectManagedFiles,
  unixNpmWrapperContent,
  validateUnixNpmWrapper,
  runVerifySmokeTests,
} from '../../scripts/prepare-bundled-runtime.mjs';
import {
  applyBundledToolchainEnv,
  getBundledBinDirPlan,
  getBundledBinDirs,
  inspectBundledBinDirHealth,
  isValidUnixNpmWrapper,
  resolveBundledNpmCliScript,
} from '../../server/utils/bundled-tools.js';
import {
  BUILTIN_MCP_SERVERS,
  applyBuiltinMcpEnvCleanup,
  classifyMcpRuntime,
  extractBuiltinArgDirectories,
  findBuiltinMcp,
  isAbsoluteFsPath,
  isSecretEnvKey,
  validateBuiltinMcpInput,
} from '../../server/utils/builtin-mcp-servers.js';
import {
  CN_MIRROR_NPM_REGISTRY,
  CN_MIRROR_UV_INDEX,
  CN_MIRROR_UV_PYTHON,
  buildMcpNetworkEnv,
  classifyMcpFailure,
  extractProxySecrets,
  hasCustomNpmRegistry,
  hasCustomUvIndex,
  hasCustomUvPythonMirror,
  maskProxyUrl,
  mergeLoopbackNoProxy,
  normalizeProxyUrlString,
} from '../../server/utils/mcp-network-env.js';
import {
  isTunnelRestrictedLocalOnly,
} from '../../server/services/local-only-gate.js';
import {
  probeHttpProxyProtocol,
  clearLocalProxyCache,
  detectLocalProxy,
} from '../../server/routes/version-check.js';
import {
  assertSafeWinCmdArgs,
  formatCommandLine,
  hasStaticAuthHeader,
  isMcpOAuthWwwAuthenticate,
  listToolsFromCfg,
  normalizeMcpFormInput,
  normalizeWinStdioCommand,
  parseCommandLine,
  probeStdioInitialize,
  redactSecretValues,
  resolveWinNativeCommand,
  spawnMcpCommand,
} from '../../server/routes/mcp.js';
import { formatPingDetail } from '../../client/src/utils/mcpPingFormat.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpBase = fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : os.tmpdir();
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack || err?.message || err)}`);
  }
}

function withTmp(tag, fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, `cgui-r360-unit-${tag}-`)));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function listenServer(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.off('error', reject);
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function trackSockets(server) {
  const socks = new Set();
  server.on('connection', (sock) => {
    socks.add(sock);
    sock.once('close', () => socks.delete(sock));
  });
  server._trackedSockets = socks;
  return server;
}

function closeServer(server) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, 200);
    if (server._trackedSockets) {
      for (const s of server._trackedSockets) {
        try { s.destroy(); } catch {}
      }
    }
    try { server.closeAllConnections?.(); } catch {}
    server.close(() => { clearTimeout(t); resolve(); });
  });
}

console.log('r360-mcp-installer-hardening 白盒单测');

// ── 1. 随包运行时包装脚本、严检、坏包 PATH 降级与 Windows npm-cli.js 锚定 ──
if (process.platform !== 'win32') {
  await check('1.1 非 Windows 实体 #!/bin/sh 包装脚本校验：通过正常脚本，拒软链、解引用残骸、缺执行位', () => {
    withTmp('wrapper', (tmp) => {
      const stage = path.join(tmp, 'rt');
      fs.mkdirSync(path.join(stage, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(stage, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
      const cli = Buffer.from('#!/usr/bin/env node\nconsole.log("10.9.9")\n');
      fs.writeFileSync(path.join(stage, 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'), cli, { mode: 0o755 });
      const npxPath = path.join(stage, 'bin', 'npx');
      fs.writeFileSync(npxPath, unixNpmWrapperContent('npx'), { mode: 0o755 });

      assert.equal(isValidUnixNpmWrapper(npxPath, { toolName: 'npx' }), true);
      const meta = validateUnixNpmWrapper(stage, 'bin/npx', npxPath, 'darwin');
      assert.equal(meta.sha256, sha256(cli));
      assert.equal(meta.name, 'npx-cli.js');

      // 解引用残骸 require('../lib/cli.js') 必须拒
      fs.writeFileSync(npxPath, "#!/usr/bin/env node\nrequire('../lib/cli.js')(process)\n", { mode: 0o755 });
      assert.equal(isValidUnixNpmWrapper(npxPath, { toolName: 'npx' }), false);
      assert.throws(() => validateUnixNpmWrapper(stage, 'bin/npx', npxPath, 'darwin'), /解引用损坏/);

      // 符号链必须拒
      fs.rmSync(npxPath);
      fs.symlinkSync('../lib/node_modules/npm/bin/npx-cli.js', npxPath);
      assert.equal(isValidUnixNpmWrapper(npxPath, { toolName: 'npx' }), false);
      assert.throws(() => validateUnixNpmWrapper(stage, 'bin/npx', npxPath, 'darwin'), /禁止使用符号链/);
    });
  });

  await check('1.2 损坏旧随包 bin/npx 触发降级移至 PATH 末尾（幂等不遮蔽系统 npx，保留末尾随包 uvx）', () => {
    withTmp('degrade-path', (tmp) => {
      const anchor = path.join(tmp, 'Resources');
      const rtDir = path.join(anchor, '_up_', 'vendor', 'bundled-runtime');
      fs.mkdirSync(path.join(rtDir, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(rtDir, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
      const nodeBuf = Buffer.from('#!/bin/sh\necho v22.24.0\n');
      const uvxBuf = Buffer.from('#!/bin/sh\necho uvx\n');
      fs.writeFileSync(path.join(rtDir, 'bin', 'node'), nodeBuf, { mode: 0o755 });
      fs.writeFileSync(path.join(rtDir, 'bin', 'uvx'), uvxBuf, { mode: 0o755 });
      // 模拟旧装机包解引用损坏的 bin/npx
      fs.writeFileSync(path.join(rtDir, 'bin', 'npx'), "#!/usr/bin/env node\nrequire('../lib/cli.js')(process)\n", { mode: 0o755 });
      fs.writeFileSync(path.join(rtDir, 'manifest.json'), JSON.stringify({
        schemaVersion: 1,
        target: `${process.platform}-${process.arch}`,
        generatedAt: '2026-12-30T00:00:00Z',
        signatureMode: 'none',
        npmVersion: '10.9.9',
        tools: {
          node: { version: '22.24.0', license: 'MIT', emulated: false, entry: 'bin/node' },
          uv: { version: '0.14.0', license: 'MIT', emulated: false, entry: 'bin/uvx' },
        },
        files: [
          { path: 'bin/node', size: nodeBuf.length, sha256: sha256(nodeBuf), executable: true },
          { path: 'bin/uvx', size: uvxBuf.length, sha256: sha256(uvxBuf), executable: true },
        ],
      }));

      const plan = getBundledBinDirPlan({ resourcesDir: anchor });
      assert.equal(plan.health.safeForPathPrepend, false);
      assert.deepEqual(plan.prependDirs, []);
      assert.deepEqual(plan.appendDirs, [path.join(rtDir, 'bin')]);
      // 向后兼容：getBundledBinDirs 仅返回可前置目录数组
      assert.deepEqual(getBundledBinDirs({ resourcesDir: anchor }), []);

      // 即使父 PATH 已经把坏 bin/ 排在首位，applyBundledToolchainEnv 重复调用也必须幂等将其移到末尾
      const envObj = { PATH: `${path.join(rtDir, 'bin')}:/usr/local/bin:/usr/bin` };
      applyBundledToolchainEnv(envObj, { resourcesDir: anchor, execPath: path.join(rtDir, 'bin', 'node') });
      applyBundledToolchainEnv(envObj, { resourcesDir: anchor, execPath: path.join(rtDir, 'bin', 'node') });
      const parts = envObj.PATH.split(':');
      assert.equal(parts[0], '/usr/local/bin', '系统目录须位于坏随包目录之前');
      assert.equal(parts[parts.length - 1], path.join(rtDir, 'bin'), '坏随包目录须降级至 PATH 末尾兜底 uvx');
      assert.equal(parts.filter((d) => d === path.join(rtDir, 'bin')).length, 1, '重复调用不得重复追加');
    });
  });

  await check('1.3 collectManagedFiles 与 runVerifySmokeTests 极简 PATH 烟测通过', () => {
    withTmp('smoke-ok', (tmp) => {
      const stage = path.join(tmp, 'rt');
      fs.mkdirSync(path.join(stage, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(stage, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
      const fakeNode = '#!/bin/sh\nif [ "$1" = "--version" ]; then echo v22.24.0; exit 0; fi\necho 10.9.9\n';
      fs.writeFileSync(path.join(stage, 'bin', 'node'), fakeNode, { mode: 0o755 });
      fs.writeFileSync(path.join(stage, 'bin', 'npm'), unixNpmWrapperContent('npm'), { mode: 0o755 });
      fs.writeFileSync(path.join(stage, 'bin', 'npx'), unixNpmWrapperContent('npx'), { mode: 0o755 });
      fs.writeFileSync(path.join(stage, 'bin', 'uv'), '#!/bin/sh\necho "uv 0.14.0"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(stage, 'bin', 'uvx'), '#!/bin/sh\necho "uvx 0.14.0"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(stage, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), '// npm\n', { mode: 0o755 });
      fs.writeFileSync(path.join(stage, 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'), '// npx\n', { mode: 0o755 });
      const tools = {
        node: { name: 'node', version: '22.24.0', license: 'MIT', emulated: false, requiredFiles: ['bin/node', 'bin/npm', 'bin/npx'] },
        uv: { name: 'uv', version: '0.14.0', license: 'MIT', emulated: false, requiredFiles: ['bin/uv', 'bin/uvx'] },
      };
      const { files, npmEntries } = collectManagedFiles(stage, tools, 'darwin');
      assert.equal(files.some((f) => f.path === 'bin/npx'), true);
      assert.ok(npmEntries.npm && npmEntries.npx);
      runVerifySmokeTests(stage, {
        target: `${process.platform}-${process.arch}`,
        tools: { node: {}, uv: {} },
        files,
      });
    });
  });
}

await check('1.4 resolveBundledNpmCliScript（Windows 布局模拟）正确锚定 bin\\node.exe 与 npx-cli.js', () => {
  const anchor = 'C:\\App\\Resources';
  const rtDir = 'C:\\App\\Resources\\_up_\\vendor\\bundled-runtime';
  const manifest = JSON.stringify({
    schemaVersion: 1,
    target: 'win32-x64',
    generatedAt: '2026-12-30T00:00:00Z',
    signatureMode: 'none',
    npmVersion: '10.9.9',
    tools: { node: { version: '22.24.0', license: 'MIT', emulated: false, entry: 'bin/node.exe' } },
    files: [{ path: 'bin/node.exe', size: 100, sha256: 'a'.repeat(64), executable: true }],
  });
  const dirSet = new Set([
    anchor,
    'C:\\App\\Resources\\_up_',
    'C:\\App\\Resources\\_up_\\vendor',
    rtDir,
    `${rtDir}\\bin`,
    `${rtDir}\\bin\\node_modules`,
    `${rtDir}\\bin\\node_modules\\npm`,
    `${rtDir}\\bin\\node_modules\\npm\\bin`,
  ].map((s) => s.toLowerCase()));
  const fileSet = new Set([
    `${rtDir}\\manifest.json`,
    `${rtDir}\\bin\\node.exe`,
    `${rtDir}\\bin\\node_modules\\npm\\bin\\npx-cli.js`,
  ].map((s) => s.toLowerCase()));
  const lstatFn = (p) => {
    const k = String(p).toLowerCase();
    if (dirSet.has(k)) return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, size: 0, mode: 0o755 };
    if (fileSet.has(k)) return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: 100, mode: 0o755 };
    return null;
  };
  const realpathFn = (p) => String(p);
  const readFileFn = (p) => (String(p).toLowerCase().endsWith('manifest.json') ? manifest : '// cli');
  const readdirFn = () => ['bin', 'manifest.json'];

  const hit = resolveBundledNpmCliScript('npx', {
    platform: 'win32',
    resourcesDir: anchor,
    execPath: `${rtDir}\\bin\\node.exe`,
    env: {},
    lstatFn,
    realpathFn,
    readFileFn,
    readdirFn,
  });
  assert.deepEqual(hit, {
    nodePath: `${rtDir}\\bin\\node.exe`,
    cliScript: `${rtDir}\\bin\\node_modules\\npm\\bin\\npx-cli.js`,
    source: 'bundled',
  });

  // 回退态必须返回 null
  const fbNull = resolveBundledNpmCliScript('npx', {
    platform: 'win32',
    resourcesDir: anchor,
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    env: { CGUI_BUNDLED_NODE_FALLBACK: '1' },
    lstatFn,
    realpathFn,
    readFileFn,
    readdirFn,
  });
  assert.equal(fbNull, null);
});

// ── 2. 单一事实源内置清单、供应链守卫、运行时分类与表驱动校验 ──────────────
await check('2.1 内置 11 项 MCP 供应链守卫：全 https、无投毒 zotero-mcp-server、对齐 kujenga/zotero-mcp、uvx 文案更新', () => {
  assert.equal(BUILTIN_MCP_SERVERS.length, 11);
  for (const item of BUILTIN_MCP_SERVERS) {
    assert.ok(['official', 'vendor', 'community'].includes(item.trustTier), `${item.id} 缺合法 trustTier`);
    assert.match(item.verifiedAt, /^\d{4}-\d{2}-\d{2}$/, `${item.id} 缺 verifiedAt`);
    assert.doesNotMatch(`${item.commandLine || ''} ${item.repo || ''} ${item.docs || ''}`, /zotero-mcp-server|54yyyu/i, '严禁回归投毒包或旧仓库');
    if (item.url) {
      assert.equal(new URL(item.url).protocol, 'https:', `${item.id} 远程端点必须 https`);
    }
    if (item.docs) {
      assert.equal(new URL(item.docs).protocol, 'https:', `${item.id} 文档链接必须 https`);
    }
  }
  const zotero = findBuiltinMcp('zotero');
  assert.equal(zotero.commandLine, 'uvx zotero-mcp');
  assert.equal(zotero.repo, 'kujenga/zotero-mcp');
  assert.equal(zotero.docs, 'https://github.com/kujenga/zotero-mcp');
  for (const uvId of ['fetch', 'paper-search-mcp', 'zotero']) {
    const it = findBuiltinMcp(uvId);
    assert.doesNotMatch(it.note, /需先装\s*uv/, `${uvId} 不应再提示需先装 uv`);
  }
  assert.equal(isSecretEnvKey('TAVILY_API_KEY', findBuiltinMcp('tavily')), true);
  assert.equal(isSecretEnvKey('ZOTERO_LOCAL', findBuiltinMcp('zotero')), false);
});

await check('2.2 classifyMcpRuntime / isAbsoluteFsPath / applyBuiltinMcpEnvCleanup / validateBuiltinMcpInput 全边界', () => {
  assert.deepEqual(classifyMcpRuntime('npx', ['-y', 'pkg']), { runtime: 'npx', cliArgOffset: 0, wrappedByNode: false });
  assert.deepEqual(
    classifyMcpRuntime('C:\\App\\bin\\node.exe', ['C:\\App\\bin\\node_modules\\npm\\bin\\npx-cli.js', '-y', '@modelcontextprotocol/server-filesystem', 'D:\\Work']),
    { runtime: 'npx', cliArgOffset: 1, wrappedByNode: true },
  );
  assert.deepEqual(classifyMcpRuntime('C:\\Tools\\uvx.exe', ['mcp-server-fetch']), { runtime: 'uvx', cliArgOffset: 0, wrappedByNode: false });

  assert.equal(isAbsoluteFsPath('/Users/alice/My Project'), true);
  assert.equal(isAbsoluteFsPath('D:\\R&D\\My Docs'), true);
  assert.equal(isAbsoluteFsPath('\\\\fileserver\\share\\docs'), true);
  for (const bad of [
    '', '   ', './rel', '../up', '~/Desktop', '-y', 'C:relative', '/bad\npath', '/bad\0path',
    ' /leading/space', '/trailing/space ', '/Users/alice/../etc', 'C:\\Work\\..\\Windows',
    'C:\\Work\\.. \\Windows', 'C:\\Work\\...\\Windows', '\\\\server\\share\\..',
  ]) {
    assert.equal(isAbsoluteFsPath(bad), false, `非法路径应拒: ${JSON.stringify(bad)}`);
  }

  // Filesystem 在 Windows node.exe + npx-cli.js 形态下准确跳过 args[0] 提取目录并校验全部目录；未匹配包名返回 []
  const fsTpl = findBuiltinMcp('filesystem');
  assert.deepEqual(
    extractBuiltinArgDirectories(fsTpl, 'C:\\rt\\bin\\node.exe', ['C:\\rt\\bin\\node_modules\\npm\\bin\\npx-cli.js', '-y', '@modelcontextprotocol/server-filesystem', 'D:\\R&D\\My Docs']),
    ['D:\\R&D\\My Docs'],
  );
  assert.deepEqual(
    extractBuiltinArgDirectories(fsTpl, 'npx', ['-y', 'other-unmatched-pkg', '/tmp/a']),
    [],
    'prefixes 非空且未匹配到包名时须返回 []',
  );
  assert.equal(validateBuiltinMcpInput('filesystem', { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] }).ok, false);
  assert.equal(validateBuiltinMcpInput('filesystem', { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp/ok', '~/bad'] }).ok, false);
  assert.equal(validateBuiltinMcpInput('filesystem', {
    command: 'C:\\rt\\bin\\node.exe',
    args: ['C:\\rt\\bin\\node_modules\\npm\\bin\\npx-cli.js', '-y', '@modelcontextprotocol/server-filesystem', 'D:\\R&D\\My Docs'],
  }).ok, true);

  // Zotero 互斥模式残留键清洗与双模式校验
  const cleanedLocal = applyBuiltinMcpEnvCleanup('zotero', {
    ZOTERO_LOCAL: 'true',
    ZOTERO_API_KEY: 'old-key',
    ZOTERO_LIBRARY_ID: '12345',
    ZOTERO_LIBRARY_TYPE: 'user',
    KEEP_ME: '1',
  });
  assert.deepEqual(cleanedLocal, { ZOTERO_LOCAL: 'true', KEEP_ME: '1' });
  assert.equal(validateBuiltinMcpInput('zotero', { env: { ZOTERO_LOCAL: 'true' } }).ok, true);
  assert.equal(validateBuiltinMcpInput('zotero', { env: {} }).ok, false);
  assert.equal(validateBuiltinMcpInput('zotero', { env: { ZOTERO_API_KEY: 'k1' } }).ok, false);
  assert.equal(validateBuiltinMcpInput('zotero', { env: { ZOTERO_API_KEY: 'k1', ZOTERO_LIBRARY_ID: '42' } }).ok, true);

  // 未知模板拒绝
  assert.equal(validateBuiltinMcpInput('non-existent-tpl', {}).code, 'UNKNOWN_TEMPLATE');
});

// ── 3. 零外网代理探针、缓存、脱敏、NO_PROXY、企业私服与国内镜像策略 ─────────
await check('3.1 probeHttpProxyProtocol 拒绝非 HTTP 与普通本地 Web 服务，放行真 HTTP 代理（含 IPv6 去括号）', async () => {
  // ① 非 HTTP 服务（SSH Banner）
  const sshSrv = trackSockets(net.createServer((sock) => {
    sock.write('SSH-2.0-OpenSSH_9.6\r\n');
    sock.end();
  }));
  // ② 普通本地 HTTP Web 服务（GET / 200，无 CONNECT 200/407）
  const webSrv = trackSockets(http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Hello Jupyter');
  }));
  // ③ 真实 HTTP 代理（origin-form GET / 返回 400 Bad Request）
  const proxySrv = trackSockets(net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      sock.end();
    });
  }));

  const sshPort = await listenServer(sshSrv);
  const webPort = await listenServer(webSrv);
  const proxyPort = await listenServer(proxySrv);
  try {
    assert.equal(await probeHttpProxyProtocol('127.0.0.1', sshPort, { requireProxySignal: true }), false);
    assert.equal(await probeHttpProxyProtocol('127.0.0.1', webPort, { requireProxySignal: true }), false);
    assert.equal(await probeHttpProxyProtocol('127.0.0.1', proxyPort, { requireProxySignal: true }), true);
    // 显式系统代理（requireProxySignal: false）放行标准 HTTP 响应
    assert.equal(await probeHttpProxyProtocol('127.0.0.1', proxyPort, { requireProxySignal: false }), true);

    // detectLocalProxy 固定优先级：只选中真实代理端口，跳过 SSH 与普通 Web
    clearLocalProxyCache();
    const picked = await detectLocalProxy({
      baseEnv: {},
      readSystem: async () => null,
      ports: [sshPort, webPort, proxyPort],
    });
    assert.equal(picked, `http://127.0.0.1:${proxyPort}`);
  } finally {
    await Promise.all([closeServer(sshSrv), closeServer(webSrv), closeServer(proxySrv)]);
  }
});

await check('3.2 maskProxyUrl 与 extractProxySecrets：无凭据代理不误脱敏，含凭据代理全形态脱敏', () => {
  assert.equal(maskProxyUrl('http://127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.deepEqual(extractProxySecrets(['http://127.0.0.1:7897']), [], '无凭据代理绝不得进入脱敏集');

  const credProxy = 'http://tok_user:secret%21pass@127.0.0.1:7897';
  assert.equal(maskProxyUrl(credProxy), 'http://***@127.0.0.1:7897');
  assert.equal(maskProxyUrl(':::not-a-url:::'), null);

  const secrets = extractProxySecrets([credProxy]);
  const sample = `err via ${credProxy} user=tok_user pass=secret!pass enc=secret%21pass`;
  const redacted = redactSecretValues(sample, secrets);
  assert.equal(redacted.includes('tok_user'), false);
  assert.equal(redacted.includes('secret!pass'), false);
  assert.equal(redacted.includes('secret%21pass'), false);
});

await check('3.3 buildMcpNetworkEnv：死回环清理、SOCKS 剥离/npx 仅计 HTTP、NO_PROXY、私服整体跳过与 Windows 键去重', async () => {
  // 场景 A：npx 遇 dead HTTP + alive ALL_PROXY=socks5://，无本机 HTTP 代理 → 剥离死代理与残留 ALL_PROXY、hadLiveProxy=false、开放国内镜像
  const netA = await buildMcpNetworkEnv({
    baseEnv: {
      HTTP_PROXY: 'http://127.0.0.1:19991',
      HTTPS_PROXY: 'socks5://127.0.0.1:1080',
      ALL_PROXY: 'socks5://127.0.0.1:1080',
      all_proxy: 'socks5://127.0.0.1:1080',
      NO_PROXY: 'corp.local',
    },
    command: 'C:\\rt\\bin\\node.exe',
    args: ['C:\\rt\\bin\\node_modules\\npm\\bin\\npx-cli.js', '-y', 'pkg'],
    mirrorProfile: 'cn',
    platform: 'win32',
    detectProxy: async () => null,
    probeHttp: async () => false,
    probeTcpFn: async (_h, p) => p === 1080,
    applyToolchain: () => {},
    readFileFn: () => { throw new Error('ENOENT'); },
  });
  assert.equal(netA.runtime, 'npx');
  assert.equal(netA.hadLiveProxy, false, 'npx 不应把 ALL_PROXY=socks5 计为存活 HTTP 代理');
  assert.equal(netA.canMirrorFallback, true);
  assert.equal(netA.mirrorApplied, true);
  assert.equal(netA.env.npm_config_registry, CN_MIRROR_NPM_REGISTRY);
  assert.equal(netA.env.HTTP_PROXY, undefined);
  assert.equal(netA.env.HTTPS_PROXY, undefined);
  assert.equal(netA.env.ALL_PROXY, undefined, 'npx 进入镜像回退时须清除残留 ALL_PROXY');
  assert.equal(netA.env.all_proxy, undefined, 'npx 进入镜像回退时须清除残留 all_proxy');

  // 场景 A2：无 scheme 代理（含凭据与裸 host:port）自动补全 scheme 并强制注入 Windows 单一大写 NO_PROXY
  assert.equal(normalizeProxyUrlString('127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(normalizeProxyUrlString('u1:p%211@127.0.0.1:7897'), 'http://u1:p%211@127.0.0.1:7897');
  const netNoScheme = await buildMcpNetworkEnv({
    baseEnv: {
      HTTPS_PROXY: 'u1:p%211@127.0.0.1:7897',
      NO_PROXY: 'corp.local',
    },
    command: 'npx',
    args: ['-y', 'pkg'],
    platform: 'win32',
    detectProxy: async () => null,
    probeHttp: async (_h, p) => p === 7897,
    applyToolchain: () => {},
    readFileFn: () => { throw new Error('ENOENT'); },
  });
  assert.equal(netNoScheme.hadLiveProxy, true);
  assert.equal(netNoScheme.env.HTTPS_PROXY, 'http://u1:p%211@127.0.0.1:7897', '无 scheme 代理必须补全 http:// 以防 ProxyAgent 抛错');
  assert.equal(netNoScheme.proxyUsed, 'http://***@127.0.0.1:7897');
  assert.equal(netNoScheme.env.NO_PROXY, mergeLoopbackNoProxy('corp.local'));
  assert.equal(netNoScheme.env.no_proxy, undefined, 'Windows 仅写单一规范大写 NO_PROXY 键');

  // 场景 A3：npm_config_https_proxy / npm_config_proxy 在 npx/npm 场景须计入 activeHttpProxy 且不触发自动探测覆盖
  let detectCalledForNpmProxy = false;
  const netNpmProxy = await buildMcpNetworkEnv({
    baseEnv: {
      npm_config_https_proxy: 'http://npmuser:npmpass@127.0.0.1:7897',
    },
    command: 'npx',
    args: ['-y', 'pkg'],
    mirrorProfile: 'cn',
    platform: 'win32',
    detectProxy: async () => { detectCalledForNpmProxy = true; return 'http://127.0.0.1:7890'; },
    probeHttp: async (_h, p) => p === 7897,
    applyToolchain: () => {},
    readFileFn: () => { throw new Error('ENOENT'); },
  });
  assert.equal(detectCalledForNpmProxy, false, '已有存活 npm_config_https_proxy 时不应冗余探测覆盖');
  assert.equal(netNpmProxy.hadLiveProxy, true);
  assert.equal(netNpmProxy.proxyUsed, 'http://***@127.0.0.1:7897');
  assert.equal(netNpmProxy.canMirrorFallback, false);
  assert.equal(netNpmProxy.mirrorApplied, false);
  assert.equal(netNpmProxy.env.npm_config_registry, undefined);

  // 场景 B：uv 自定义 PyPI 私服（uv.toml via XDG_CONFIG_HOME，含注释行区分）→ 整体跳过 UV_DEFAULT_INDEX 与 UV_PYTHON_INSTALL_MIRROR
  const uvTomlCommentOnly = '# default-index = "https://corp.invalid/simple"\n';
  const uvTomlCorp = '# corp\n[[index]]\nurl = "https://pypi.corp.example/simple"\n';
  assert.equal(hasCustomUvIndex({ XDG_CONFIG_HOME: '/cfg' }, { platform: 'darwin', readFileFn: () => uvTomlCommentOnly }), false);
  assert.equal(hasCustomUvIndex({ XDG_CONFIG_HOME: '/cfg' }, { platform: 'darwin', readFileFn: () => uvTomlCorp }), true);

  const netUvCorp = await buildMcpNetworkEnv({
    baseEnv: { XDG_CONFIG_HOME: '/cfg' },
    command: 'uvx',
    args: ['mcp-server-fetch'],
    mirrorProfile: 'cn',
    platform: 'darwin',
    detectProxy: async () => null,
    applyToolchain: () => {},
    readFileFn: () => uvTomlCorp,
  });
  assert.equal(netUvCorp.canMirrorFallback, false);
  assert.equal(netUvCorp.mirrorApplied, false);
  assert.equal(netUvCorp.mirrorSkippedReason, 'custom_uv_index');
  assert.equal(netUvCorp.env.UV_DEFAULT_INDEX, undefined);
  assert.equal(netUvCorp.env.UV_PYTHON_INSTALL_MIRROR, undefined);

  // 场景 C：uv 仅自定义 UV_PYTHON_INSTALL_MIRROR 时跳过 Python 镜像但仍注入 PyPI 镜像
  assert.equal(hasCustomUvPythonMirror({ UV_PYTHON_INSTALL_MIRROR: 'https://py.corp/' }), true);
  const netUvPyOnly = await buildMcpNetworkEnv({
    baseEnv: { UV_PYTHON_INSTALL_MIRROR: 'https://py.corp/' },
    command: 'uvx',
    args: ['zotero-mcp'],
    mirrorProfile: 'cn',
    platform: 'darwin',
    detectProxy: async () => null,
    applyToolchain: () => {},
    readFileFn: () => { throw new Error('ENOENT'); },
  });
  assert.equal(netUvPyOnly.canMirrorFallback, true);
  assert.equal(netUvPyOnly.mirrorApplied, true);
  assert.equal(netUvPyOnly.env.UV_DEFAULT_INDEX, CN_MIRROR_UV_INDEX);
  assert.equal(netUvPyOnly.env.UV_PYTHON_INSTALL_MIRROR, 'https://py.corp/');

  // 场景 D：无自定义私服时 uv 注入双镜像；npmrc 注释与官方源不误拦
  const netUvBoth = await buildMcpNetworkEnv({
    baseEnv: {},
    command: 'uvx',
    args: ['zotero-mcp'],
    mirrorProfile: 'cn',
    platform: 'darwin',
    detectProxy: async () => null,
    applyToolchain: () => {},
    readFileFn: () => { throw new Error('ENOENT'); },
  });
  assert.equal(netUvBoth.env.UV_DEFAULT_INDEX, CN_MIRROR_UV_INDEX);
  assert.equal(netUvBoth.env.UV_PYTHON_INSTALL_MIRROR, CN_MIRROR_UV_PYTHON);

  assert.equal(hasCustomNpmRegistry({}, { readFileFn: () => '; registry=https://private.corp/\nregistry=https://registry.npmjs.org/\n' }), false);
  assert.equal(hasCustomNpmRegistry({}, { readFileFn: () => 'registry=https://npm.corp.example/\n' }), true);
  assert.equal(hasCustomNpmRegistry({ NPM_CONFIG_REGISTRY: 'https://npm.corp.example/' }, { readFileFn: () => '' }), true);

  // 场景 E：mergeExtraEnv=false 不泄露 extraEnv 给 CLI；mergeExtraEnv=true 合并并清理其中死代理
  const netCli = await buildMcpNetworkEnv({
    baseEnv: {},
    extraEnv: { MY_MCP_KEY: 'v1', HTTP_PROXY: 'http://127.0.0.1:19992' },
    mergeExtraEnv: false,
    detectProxy: async () => null,
    probeHttp: async () => false,
    applyToolchain: () => {},
  });
  assert.equal(netCli.env.MY_MCP_KEY, undefined);
  const netDirect = await buildMcpNetworkEnv({
    baseEnv: {},
    extraEnv: { MY_MCP_KEY: 'v1', HTTP_PROXY: 'http://127.0.0.1:19992' },
    mergeExtraEnv: true,
    detectProxy: async () => null,
    probeHttp: async () => false,
    applyToolchain: () => {},
  });
  assert.equal(netDirect.env.MY_MCP_KEY, 'v1');
  assert.equal(netDirect.env.HTTP_PROXY, undefined, 'extraEnv 中死回环代理也须被清理');
});

await check('3.4 classifyMcpFailure：区分终局错误、可重试网络故障与泛 CONNECTION_CLOSED', () => {
  assert.equal(classifyMcpFailure('HTTP 401 Unauthorized'), 'terminal');
  assert.equal(classifyMcpFailure('npm error E404 Not in this registry'), 'terminal');
  assert.equal(classifyMcpFailure('Missing required environment variables: ZOTERO_API_KEY'), 'terminal');
  assert.equal(classifyMcpFailure('spawn uvx ENOENT'), 'terminal');
  assert.equal(classifyMcpFailure('Issue: CONNECTION_CLOSED: Connection closed\nnpm error 404 Not Found'), 'terminal');
  assert.equal(classifyMcpFailure('request to https://registry.npmjs.org failed, reason: ETIMEDOUT'), 'network_or_registry');
  assert.equal(classifyMcpFailure('握手超时(server 无响应)'), 'network_or_registry');
  assert.equal(classifyMcpFailure('Issue: CONNECTION_CLOSED: Connection closed'), 'unknown');
});

// ── 4. 双引号无损往返、Windows 原生解析与安全防注入、OAuth 精确判定 ──────────
await check('4.1 formatCommandLine & parseCommandLine 双引号专用无损往返（空串/空格/单引号/内嵌双引号/尾反斜杠）', () => {
  const cases = [
    ['npx', ['-y', 'pkg', '', "C:\\Users\\O'Connor\\My Docs\\"]],
    ['npx', ['-y', '@modelcontextprotocol/server-filesystem', '/tmp/My Project Dir']],
    ['tool', ['a"b', 'a\\"b', 'a\\\\', "O'Connor", '', 'trailing\\']],
    ['uvx', ['--with', 'mcp<2', '--from', 'paper-search-mcp', 'python', '-m', 'paper_search_mcp.server']],
  ];
  for (const [cmd, args] of cases) {
    const line = formatCommandLine(cmd, args);
    const parsed = parseCommandLine(line);
    assert.deepEqual(parsed, { command: cmd, args }, `往返失真: ${line}`);
  }
});

await check('4.2 resolveWinNativeCommand & normalizeWinStdioCommand & assertSafeWinCmdArgs 全分支', async () => {
  const bundledNpm = {
    nodePath: 'C:\\NewApp\\vendor\\bundled-runtime\\bin\\node.exe',
    cliScript: 'C:\\NewApp\\vendor\\bundled-runtime\\bin\\node_modules\\npm\\bin\\npx-cli.js',
  };
  // 随包原生 npx 改写：支持含空格与 & 的路径，viaCmd=false
  const r1 = await normalizeWinStdioCommand(
    'npx',
    ['-y', '@modelcontextprotocol/server-filesystem', 'D:\\R&D\\My Docs'],
    {
      platform: 'win32',
      resolveBundledNpmCliScriptFn: () => bundledNpm,
    },
  );
  assert.equal(r1.viaCmd, false);
  assert.equal(r1.command, bundledNpm.nodePath);
  assert.deepEqual(r1.args, [bundledNpm.cliScript, '-y', '@modelcontextprotocol/server-filesystem', 'D:\\R&D\\My Docs']);

  // 失效旧随包 node.exe + old npx-cli.js 自动重指向新随包且剥离旧 npx-cli.js（零重复）
  // 同时覆盖 OldRemovedVersion\runtime\bin\...（不含 bundled-runtime 字样）真实旧安装路径
  for (const [oldNode, oldCli] of [
    [
      'C:\\OldApp\\vendor\\bundled-runtime\\bin\\node.exe',
      'C:\\OldApp\\vendor\\bundled-runtime\\bin\\node_modules\\npm\\bin\\npx-cli.js',
    ],
    [
      'C:\\Program Files\\OldRemovedVersion\\runtime\\bin\\node.exe',
      'C:\\Program Files\\OldRemovedVersion\\runtime\\bin\\node_modules\\npm\\bin\\npx-cli.js',
    ],
  ]) {
    const rStale = await normalizeWinStdioCommand(oldNode, [oldCli, '-y', 'pkg'], {
      platform: 'win32',
      existsSync: () => false,
      resolveBundledNpmCliScriptFn: () => bundledNpm,
    });
    assert.equal(rStale.command, bundledNpm.nodePath);
    assert.deepEqual(rStale.args, [bundledNpm.cliScript, '-y', 'pkg'], `失效旧路径应剥离旧 cli 零重复: ${oldNode}`);
  }

  // UNC 网络路径严禁触发旧随包自愈及主线程同步 existsSync（防 SMB 阻塞与 Net-NTLMv2 外泄）
  const forbidExists = (p) => { throw new Error(`UNC 路径禁止调用 existsSync: ${p}`); };
  const uncCases = [
    ['\\\\evil.attacker\\share\\runtime\\bin\\node.exe', ['\\\\evil.attacker\\share\\node_modules\\npm\\bin\\npx-cli.js', '-y', 'pkg']],
    ['\\\\evil.attacker\\share\\runtime\\bin\\uvx.exe', ['zotero-mcp']],
    ['\\\\evil.attacker\\share\\runtime\\bin\\node.exe', ['server.js']],
  ];
  for (const [uncCmd, uncArgs] of uncCases) {
    const rUnc = await resolveWinNativeCommand(uncCmd, uncArgs, {
      platform: 'win32',
      existsSync: forbidExists,
      resolveBundledNpmCliScriptFn: () => bundledNpm,
      resolveBundledToolFn: () => ({ path: 'C:\\NewApp\\vendor\\bundled-runtime\\bin\\uvx.exe' }),
    });
    assert.equal(rUnc.rewritten, false, `UNC 路径不得触发自愈改写: ${uncCmd}`);
    assert.equal(rUnc.file, uncCmd);
    assert.deepEqual(rUnc.args, uncArgs);
  }

  // 当旧路径实际存在时不得误触发改写
  const rExisting = await resolveWinNativeCommand(
    'C:\\Program Files\\OldRemovedVersion\\runtime\\bin\\node.exe',
    ['C:\\Program Files\\OldRemovedVersion\\runtime\\bin\\node_modules\\npm\\bin\\npx-cli.js', '-y', 'pkg'],
    {
      platform: 'win32',
      existsSync: () => true,
      resolveBundledNpmCliScriptFn: () => bundledNpm,
    },
  );
  assert.equal(rExisting.rewritten, false);
  assert.equal(rExisting.file, 'C:\\Program Files\\OldRemovedVersion\\runtime\\bin\\node.exe');

  // system-node 次选分支：无随包时自动回退系统 node.exe + 同目录 npx-cli.js
  const sysNode = 'C:\\Program Files\\nodejs\\node.exe';
  const sysNpxCli = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js';
  const rSysNode = await resolveWinNativeCommand('npx', ['-y', 'demo'], {
    platform: 'win32',
    resolveBundledNpmCliScriptFn: () => null,
    findSystemNodeExeFn: async () => sysNode,
    existsSync: (p) => p === sysNode || p === sysNpxCli,
  });
  assert.equal(rSysNode.source, 'system-node');
  assert.equal(rSysNode.viaCmd, false);
  assert.equal(rSysNode.file, sysNode);
  assert.deepEqual(rSysNode.prefixArgs, [sysNpxCli]);

  // system-uv 次选分支：无随包时自动回退 detectUv 同目录 uvx.exe
  const sysUvExe = 'C:\\Users\\demo\\.local\\bin\\uv.exe';
  const sysUvxExe = 'C:\\Users\\demo\\.local\\bin\\uvx.exe';
  const rSysUv = await resolveWinNativeCommand('uvx', ['--with', 'mcp<2', 'paper-search-mcp'], {
    platform: 'win32',
    resolveBundledToolFn: () => null,
    detectUvFn: async () => ({ installed: true, path: sysUvExe }),
    existsSync: (p) => p === sysUvxExe,
  });
  assert.equal(rSysUv.source, 'system-uv');
  assert.equal(rSysUv.viaCmd, false);
  assert.equal(rSysUv.file, sysUvxExe);
  assert.ok(rSysUv.args.includes('mcp<2'));

  // W-A12 回归：detectUv 返回裸名 'uv' 且 where uv 首位为无扩展名 shim、次位为真实 uv.exe（仅次位目录含 uvx.exe）
  const aliceUvxExe = 'C:\\Users\\Alice\\.local\\bin\\uvx.exe';
  const rSysUvWhereMulti = await resolveWinNativeCommand('uvx', ['mcp<2'], {
    platform: 'win32',
    resolveBundledToolFn: () => null,
    detectUvFn: async () => ({ installed: true, path: 'uv', via: 'PATH' }),
    whereFn: async (bin) => {
      assert.equal(bin, 'uv');
      return ['C:\\Program Files\\Git\\usr\\bin\\uv', 'C:\\Users\\Alice\\.local\\bin\\uv.exe'];
    },
    existsSync: (p) => p === aliceUvxExe,
  });
  assert.equal(rSysUvWhereMulti.file, aliceUvxExe);
  assert.equal(rSysUvWhereMulti.source, 'system-uv');
  assert.equal(rSysUvWhereMulti.viaCmd, false);
  assert.equal(rSysUvWhereMulti.rewritten, true);
  assert.deepEqual(rSysUvWhereMulti.args, ['mcp<2']);

  // W-A12 优先序守卫：双目录均存在 uvx.exe 时，.exe 命中行优先于排在前面的无扩展名 shim
  const shimDirUvxExe = 'C:\\Program Files\\Git\\usr\\bin\\uvx.exe';
  const rSysUvPreferExe = await resolveWinNativeCommand('uvx', ['mcp<2'], {
    platform: 'win32',
    resolveBundledToolFn: () => null,
    detectUvFn: async () => ({ installed: true, path: 'uv', via: 'PATH' }),
    whereFn: async () => ['C:\\Program Files\\Git\\usr\\bin\\uv', 'C:\\Users\\Alice\\.local\\bin\\uv.exe'],
    existsSync: (p) => p === shimDirUvxExe || p === aliceUvxExe,
  });
  assert.equal(rSysUvPreferExe.file, aliceUvxExe);
  assert.equal(rSysUvPreferExe.source, 'system-uv');
  assert.equal(rSysUvPreferExe.viaCmd, false);
  assert.equal(rSysUvPreferExe.rewritten, true);

  // 非 npx/npm/uvx/node 的裸名命令经 resolveMcpCommandWin 落点为 .cmd 时立即触发 assertSafeWinCmdArgs
  await assert.rejects(
    () => normalizeWinStdioCommand('custom-mcp', ['ok', 'D:\\R&D\\bad'], {
      platform: 'win32',
      resolveMcpCommandWinFn: async () => ({ file: 'C:\\Tools\\custom-mcp.cmd', viaCmd: true }),
    }),
    (e) => e.status === 400,
    '非 npx/uvx 的 .cmd 裸名在落盘前须触发 assertSafeWinCmdArgs',
  );
  const rCustomCmdOk = await normalizeWinStdioCommand('custom-mcp', ['--safe', 'arg1'], {
    platform: 'win32',
    resolveMcpCommandWinFn: async () => ({ file: 'C:\\Tools\\custom-mcp.cmd', viaCmd: true }),
  });
  assert.equal(rCustomCmdOk.viaCmd, true);

  // 失效旧随包 OldRemovedVersion\runtime\bin\uvx.exe 与 node.exe（单 node）自愈
  const rOldRuntimeUv = await normalizeWinStdioCommand(
    'C:\\Program Files\\OldRemovedVersion\\runtime\\bin\\uvx.exe',
    ['--with', 'mcp<2', 'zotero-mcp'],
    {
      platform: 'win32',
      existsSync: () => false,
      resolveBundledToolFn: (n) => (n === 'uvx' ? { path: 'C:\\NewApp\\vendor\\bundled-runtime\\bin\\uvx.exe' } : null),
    },
  );
  assert.equal(rOldRuntimeUv.command, 'C:\\NewApp\\vendor\\bundled-runtime\\bin\\uvx.exe');
  assert.equal(rOldRuntimeUv.viaCmd, false);

  const rOldRuntimeNode = await normalizeWinStdioCommand(
    'C:\\Program Files\\OldRemovedVersion\\runtime\\bin\\node.exe',
    ['server.js'],
    {
      platform: 'win32',
      existsSync: () => false,
      resolveBundledToolFn: (n) => (n === 'node' ? { path: bundledNpm.nodePath } : null),
    },
  );
  assert.equal(rOldRuntimeNode.command, bundledNpm.nodePath);
  assert.deepEqual(rOldRuntimeNode.args, ['server.js']);

  // 双无回退：显式重置 file 为逻辑工具名 'npx'，绝不带入失效旧 node.exe；含危险元字符直接 400 拒绝
  const rFallback = await resolveWinNativeCommand(
    'C:\\OldApp\\vendor\\bundled-runtime\\bin\\node.exe',
    ['C:\\OldApp\\vendor\\bundled-runtime\\bin\\node_modules\\npm\\bin\\npx-cli.js', '-y', 'pkg'],
    {
      platform: 'win32',
      existsSync: () => false,
      resolveBundledNpmCliScriptFn: () => null,
      findSystemNodeExeFn: async () => null,
    },
  );
  assert.equal(rFallback.file, 'npx');
  assert.equal(rFallback.viaCmd, true);
  assert.deepEqual(rFallback.args, ['-y', 'pkg']);

  await assert.rejects(
    () => normalizeWinStdioCommand('npx', ['-y', 'pkg', 'D:\\R&D\\bad'], {
      platform: 'win32',
      existsSync: () => false,
      resolveBundledNpmCliScriptFn: () => null,
      findSystemNodeExeFn: async () => null,
    }),
    (e) => e.status === 400,
    '双无回退 cmd.exe 必须拦截 & 元字符',
  );

  for (const ch of ['&', '|', '<', '>', '^', '%', '"', '!', '\n', '\r', '\0']) {
    assert.throws(
      () => assertSafeWinCmdArgs('C:\\tools\\demo.cmd', [`arg${ch}x`], { platform: 'win32' }),
      (e) => e.status === 400,
      `cmd.exe 须拦元字符 ${JSON.stringify(ch)}`,
    );
  }
  // 合法无元字符 .cmd 放行
  assert.doesNotThrow(() => assertSafeWinCmdArgs('C:\\tools\\demo.cmd', ['-y', 'safe-pkg'], { platform: 'win32' }));

  // uvx 优先随包原生 exe 保住 mcp<2，失效旧随包 uvx.exe 自动重指向
  const rUv = await normalizeWinStdioCommand(
    'C:\\OldApp\\vendor\\bundled-runtime\\bin\\uvx.exe',
    ['--with', 'mcp<2', '--from', 'paper-search-mcp', 'python', '-m', 'paper_search_mcp.server'],
    {
      platform: 'win32',
      existsSync: () => false,
      resolveBundledToolFn: (n) => (n === 'uvx' ? { path: 'C:\\NewApp\\vendor\\bundled-runtime\\bin\\uvx.exe' } : null),
    },
  );
  assert.equal(rUv.viaCmd, false);
  assert.equal(rUv.command, 'C:\\NewApp\\vendor\\bundled-runtime\\bin\\uvx.exe');
  assert.ok(rUv.args.includes('mcp<2'));
});

await check('4.3 normalizeMcpFormInput 4 步校验（前导 -、控制字符、非法协议、未知模板、Zotero 清洗、allowIncomplete）', async () => {
  await assert.rejects(() => normalizeMcpFormInput({ name: '-bad', transport: 'stdio', command: 'npx', args: [] }), (e) => e.status === 400);
  await assert.rejects(() => normalizeMcpFormInput({ name: 'ok', transport: 'stdio', command: '-rf', args: [] }), (e) => e.status === 400);
  await assert.rejects(() => normalizeMcpFormInput({ name: 'ok', transport: 'stdio', command: 'npx', args: ['a\nb'] }), (e) => e.status === 400);
  await assert.rejects(() => normalizeMcpFormInput({ name: 'ok', transport: 'http', url: 'file:///etc/passwd' }), (e) => e.status === 400);
  await assert.rejects(() => normalizeMcpFormInput({ name: 'ok', transport: 'http', url: 'javascript:alert(1)' }), (e) => e.status === 400);
  await assert.rejects(() => normalizeMcpFormInput({ name: 'ok', transport: 'stdio', command: 'npx', args: ['-y', 'pkg'], templateId: 'no-such' }), (e) => e.status === 400);
  await assert.rejects(() => normalizeMcpFormInput({ name: 'tavily', transport: 'stdio', command: 'npx', args: ['-y', 'tavily-mcp@latest'], templateId: 'tavily', env: {} }), (e) => e.status === 400);

  const allow = await normalizeMcpFormInput({
    name: 'tavily', transport: 'stdio', command: 'npx', args: ['-y', 'tavily-mcp@latest'], templateId: 'tavily', env: {}, allowIncomplete: true,
  });
  assert.equal(allow.name, 'tavily');

  const zoteroClean = await normalizeMcpFormInput({
    name: 'zotero',
    transport: 'stdio',
    command: 'uvx',
    args: ['zotero-mcp'],
    templateId: 'zotero',
    env: { ZOTERO_LOCAL: 'true', ZOTERO_API_KEY: 'stale', ZOTERO_LIBRARY_ID: '999', ZOTERO_LIBRARY_TYPE: 'group' },
  });
  assert.deepEqual(zoteroClean.env, { ZOTERO_LOCAL: 'true' });
});

await check('4.4 OAuth needs-auth 精确判定与 formatPingDetail 格式化', () => {
  assert.equal(hasStaticAuthHeader({ Authorization: 'Bearer x' }), true);
  assert.equal(hasStaticAuthHeader({ authorization: 'Basic abc' }), true);
  assert.equal(hasStaticAuthHeader({ 'x-api-key': 'k1' }), false);

  assert.equal(isMcpOAuthWwwAuthenticate('Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource"'), true);
  assert.equal(isMcpOAuthWwwAuthenticate('Bearer error="invalid_token", resource_metadata="https://x/meta"'), true);
  assert.equal(isMcpOAuthWwwAuthenticate('Bearer realm="api"'), false, '普通 401 Bearer 不得误判为 MCP OAuth');
  assert.equal(isMcpOAuthWwwAuthenticate('Basic realm="admin"'), false);
  assert.equal(isMcpOAuthWwwAuthenticate(''), false);

  assert.match(formatPingDetail({ status: 'needs-auth', needsAuth: true, ms: 30, detail: 'needs-auth' }), /OAuth/);
  assert.match(formatPingDetail({ status: 'ok', viaMirror: true, ms: 420, detail: 'connected' }), /国内镜像/);
  assert.equal(formatPingDetail({ status: 'ok', viaMirror: false, ms: 18, detail: 'connected' }), '18ms · connected');
  assert.equal(formatPingDetail({ error: '仅本机允许执行 MCP 连通探测', code: 'LOCAL_ONLY' }), '仅本机允许执行 MCP 连通探测');
});

await check('4.5 CI 配置 .github/workflows/tauri.yml（macOS + Windows）与 public-build.cjs 均启用 --verify-only --smoke', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'tauri.yml'), 'utf8');
  const pub = fs.readFileSync(path.join(ROOT, 'scripts', 'public-build.cjs'), 'utf8');
  assert.ok(yml.includes('--verify-only --smoke'), 'tauri.yml 须追加 --smoke 自检');
  assert.ok(/Verify Windows bundled runtime[\s\S]{0,400}--verify-only --smoke/.test(yml), 'tauri.yml Windows 须补对称 --smoke 自检');
  assert.ok(pub.includes("'--verify-only', '--smoke'"), 'public-build.cjs 须追加 --smoke 自检');
});

// ── 5. R1 安全与跨平台补充守卫（公网受限门禁、spawnMcpCommand、windowsHide、Not checked 端到端）──
await check('5.1 静态外置隧道与动态托管隧道公网受限门禁：/api/mcp* 与 /api/mcp-workspace* 全量非 GET/HEAD 返 403 LOCAL_ONLY + 路由双检', () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const p of [
      '/api/mcp',
      '/api/mcp/demo/config',
      '/api/mcp/demo',
      '/api/mcp/demo/enable',
      '/api/mcp/demo/disable',
      '/api/mcp/demo/autoapprove',
      '/api/mcp/demo/tools',
      '/api/mcp/demo/login',
      '/api/mcp/demo/logout',
      '/api/mcp/preview-tools',
      '/api/mcp-workspace',
      '/api/mcp-workspace/approval',
    ]) {
      assert.equal(
        isTunnelRestrictedLocalOnly(method, p, { hasQuery: false }),
        true,
        `受限态 ${method} ${p} 必须强制 LOCAL_ONLY`,
      );
    }
  }
  // 无参只读脱敏端点仍保持放行由路由脱敏
  assert.equal(isTunnelRestrictedLocalOnly('GET', '/api/mcp', { hasQuery: false }), false);
  assert.equal(isTunnelRestrictedLocalOnly('GET', '/api/mcp/demo/config', { hasQuery: false }), false);
  assert.equal(isTunnelRestrictedLocalOnly('GET', '/api/mcp', { hasQuery: true }), true);

  // 源码守卫：mcp.js 全部 MCP 写端点入口均有 isTunnelRestrictedRead(req) 双检
  const mcpSrc = fs.readFileSync(path.join(ROOT, 'server/routes/mcp.js'), 'utf8');
  for (const sig of [
    "router.post('/mcp',",
    "router.put('/mcp/:name/config',",
    "router.delete('/mcp/:name',",
    "router.put('/mcp/:name/enable',",
    "router.put('/mcp/:name/disable',",
    "router.put('/mcp/:name/autoapprove',",
    "router.put('/mcp/:name/tools',",
    "router.post('/mcp/preview-tools',",
    "router.post('/mcp/:name/login',",
    "router.post('/mcp/:name/logout',",
    "router.put('/mcp-workspace',",
    "router.put('/mcp-workspace/approval',",
  ]) {
    const idx = mcpSrc.indexOf(sig);
    assert.ok(idx > 0, `未找到路由声明: ${sig}`);
    const head = mcpSrc.slice(idx, idx + 320);
    assert.match(head, /if\s*\(\s*isTunnelRestrictedRead\(req\)\s*\)/, `${sig} 入口缺少 isTunnelRestrictedRead 双检`);
  }
});

await check('5.2 spawnMcpCommand win32 全分支（原生直启 / viaCmd 拦截 / winCmdSpawnSpec）与全链路 windowsHide: true 源码守卫', async () => {
  const calls = [];
  const fakeSpawn = (file, args, opts) => {
    calls.push({ file, args, opts });
    return { pid: 12345 };
  };
  // 分支 1：win32 原生 node.exe + npx-cli.js 直启（不经 cmd.exe，保留含 & 参数且 windowsHide: true）
  await spawnMcpCommand('npx', ['-y', 'pkg', 'D:\\R&D\\Docs'], { env: {} }, {
    platform: 'win32',
    spawnFn: fakeSpawn,
    resolveWinNativeCommandFn: async () => ({
      file: 'C:\\rt\\bin\\node.exe',
      prefixArgs: ['C:\\rt\\bin\\node_modules\\npm\\bin\\npx-cli.js'],
      args: ['-y', 'pkg', 'D:\\R&D\\Docs'],
      viaCmd: false,
      source: 'bundled',
    }),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'C:\\rt\\bin\\node.exe');
  assert.deepEqual(calls[0].args, ['C:\\rt\\bin\\node_modules\\npm\\bin\\npx-cli.js', '-y', 'pkg', 'D:\\R&D\\Docs']);
  assert.equal(calls[0].opts.windowsHide, true);

  // 分支 2：win32 viaCmd 含危险元字符直接 400 拒绝且零 spawn
  await assert.rejects(
    () => spawnMcpCommand('custom-tool', ['safe', 'bad&cmd'], { env: {} }, {
      platform: 'win32',
      spawnFn: fakeSpawn,
      resolveWinNativeCommandFn: async () => ({ file: 'custom-tool', prefixArgs: [], args: ['safe', 'bad&cmd'], viaCmd: false, source: 'direct' }),
      resolveMcpCommandWinFn: async () => ({ file: 'C:\\Tools\\custom-tool.cmd', viaCmd: true }),
    }),
    (e) => e.status === 400,
  );
  assert.equal(calls.length, 1, '拦截危险元字符时绝不得触发 spawn');

  // 分支 3：win32 viaCmd 合法参数走 winCmdSpawnSpec 且带 windowsHide: true
  await spawnMcpCommand('custom-tool', ['--flag', 'My Dir'], { env: {} }, {
    platform: 'win32',
    spawnFn: fakeSpawn,
    resolveWinNativeCommandFn: async () => ({ file: 'custom-tool', prefixArgs: [], args: ['--flag', 'My Dir'], viaCmd: false, source: 'direct' }),
    resolveMcpCommandWinFn: async () => ({ file: 'C:\\Tools\\custom-tool.cmd', viaCmd: true }),
  });
  assert.equal(calls.length, 2);
  assert.match(calls[1].file, /cmd\.exe$/i);
  assert.equal(calls[1].opts.windowsHide, true);
  assert.equal(calls[1].opts.windowsVerbatimArguments, true);

  // 源码守卫：mcp.js / version-check.js / picker.js 关键执行点均含 windowsHide: true，picker.js 经 powershellExePath + UTF8
  const mcpSrc = fs.readFileSync(path.join(ROOT, 'server/routes/mcp.js'), 'utf8');
  const vcSrc = fs.readFileSync(path.join(ROOT, 'server/routes/version-check.js'), 'utf8');
  const pickerSrc = fs.readFileSync(path.join(ROOT, 'server/routes/picker.js'), 'utf8');
  const ymlSrc = fs.readFileSync(path.join(ROOT, '.github/workflows/tauri.yml'), 'utf8');
  const prepSrc = fs.readFileSync(path.join(ROOT, 'scripts/prepare-bundled-runtime.mjs'), 'utf8');
  assert.match(mcpSrc, /execFileP\('where', \[command\], \{ timeout: 5000, env, windowsHide: true \}\)/, 'mcp.js where 须传 env 与 windowsHide: true');
  assert.match(vcSrc, /run\('reg', \['query',[^\n]+windowsHide:\s*true/, 'version-check.js reg query 须 windowsHide: true');
  assert.match(vcSrc, /execFileP\(bin, \['--version'\], \{ timeout: 5000, windowsHide: true \}\)/, 'version-check.js detectUv 须 windowsHide: true');
  assert.match(pickerSrc, /powershellExePath\(process\.env\)/, 'picker.js Windows 须走 powershellExePath');
  assert.match(pickerSrc, /'-ExecutionPolicy', 'Bypass'/, 'picker.js Windows 须传 -ExecutionPolicy Bypass');
  assert.match(pickerSrc, /\[Console\]::OutputEncoding = \$OutputEncoding = \[System\.Text\.Encoding\]::UTF8/, 'picker.js Windows 须设 UTF8 输出编码');
  assert.match(pickerSrc, /windowsHide:\s*true/, 'picker.js Windows 须传 windowsHide: true');
  assert.match(pickerSrc, /\$dlg\.Description = \$env:CGUI_PICKER_PROMPT/, 'picker.js Windows prompt 须经环境变量传参防弯引号逃逸');
  assert.match(pickerSrc, /\$dlg\.SelectedPath = \$env:CGUI_PICKER_START_DIR/, 'picker.js Windows startDir 须经环境变量传参');
  assert.ok(!pickerSrc.includes('escPS'), 'picker.js 不得再通过字符串拼接进 PowerShell 单引号');
  assert.match(ymlSrc, /\$PSNativeCommandUseErrorActionPreference = \$true/, 'tauri.yml Windows pwsh 须启 native error preference');
  assert.match(ymlSrc, /if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/, 'tauri.yml Windows pwsh 须检查 LASTEXITCODE');
  assert.match(prepSrc, /\^\[A-Za-z\]:\[\\\\\/\]/, 'prepare-bundled-runtime.mjs safeComSpec 须要求盘符绝对路径');

  // 包装脚本超 64 KiB 时必须拒绝读取
  assert.equal(
    isValidUnixNpmWrapper('/fake/bin/npx', {
      toolName: 'npx',
      lstatFn: () => ({ isSymbolicLink: () => false, isFile: () => true, size: 65 * 1024, mode: 0o755 }),
      readFileFn: () => { throw new Error('超过 64 KiB 时禁止读取文件内容'); },
    }),
    false,
  );

  // R2 安全守卫：disable / ping / login 凭据脱敏 + GET /config 公网受限未命中本地直接 404（零 CLI 调用）
  const disableBlock = mcpSrc.slice(mcpSrc.indexOf("router.put('/mcp/:name/disable'"), mcpSrc.indexOf('export async function normalizeMcpFormInput'));
  assert.match(disableBlock, /const secrets = \[\.\.\.extractProxySecretsFromEnv\(process\.env\)\];/, 'disable 顶层须初始化 secrets');
  assert.match(disableBlock, /collectMcpSecrets\(\{ env: config\.env, headers: config\.headers, raw: config\.raw \}\)/, 'disable 须收集配置凭据');
  assert.match(disableBlock, /extractProxySecrets\(\[config\.url, config\.raw\?\.url\]\)/, 'disable 须收集 URL 凭据');
  assert.match(disableBlock, /runClaude\(\['mcp', 'remove', name\], \{ env: net\.env, redactSecrets: secrets \}\)/, 'disable remove 须传 net.env 与 redactSecrets');
  assert.match(disableBlock, /redactSecretValues\(err\?\.message \|\| '停用失败', secrets\)/, 'disable catch 须脱敏');

  const pingBlock = mcpSrc.slice(mcpSrc.indexOf("router.get('/mcp/:name/ping'"), mcpSrc.indexOf("router.post('/mcp/:name/login'"));
  assert.match(pingBlock, /extractProxySecrets\(\[cfg\?\.url\]\)/, 'ping cfgSecrets 须包含 cfg.url 凭据');

  const loginBlock = mcpSrc.slice(mcpSrc.indexOf("router.post('/mcp/:name/login'"), mcpSrc.indexOf("router.post('/mcp/:name/logout'"));
  assert.match(loginBlock, /const secrets = \[\.\.\.extractProxySecretsFromEnv\(process\.env\)\];\s*try\s*\{/, 'login secrets 须提升至 try 外供 catch 复用');
  assert.match(loginBlock, /secrets\.push\(\.\.\.net\.proxySecrets\)/, 'login 须追加 net.proxySecrets 并在 catch 复用');

  const getCfgBlock = mcpSrc.slice(mcpSrc.indexOf("router.get('/mcp/:name/config'"), mcpSrc.indexOf("router.put('/mcp/:name/autoapprove'"));
  assert.match(getCfgBlock, /if \(restricted\) \{\s*res\.setHeader\('Cache-Control', 'no-store'\);\s*return res\.status\(404\)\.json\(\{ error: 'Server not found' \}\);\s*\}\s*const details = await getServerDetails\(name\);/, 'GET /config 受限态未命中本地配置时须直接 404 零 CLI 调用');

  // listToolsFromCfg 遇到 status=400 校验错须向上抛出而非吞为 200（借助非法命令参数在 win32 下验证源码分支存在）
  assert.match(mcpSrc, /if \(spawnIt instanceof Error\) \{\s*if \(spawnIt\.status === 400\) throw spawnIt;/, 'listToolsFromCfg 须向上抛 status=400');
  assert.equal(typeof listToolsFromCfg, 'function');

  // probeStdioInitialize 遇 win32 危险元字符收口为 status: 'error' 且零 spawn
  const initWinErr = await probeStdioInitialize(
    { command: 'custom-tool', args: ['safe', 'bad&cmd'], env: {} },
    5000,
    {},
    {
      platform: 'win32',
      spawnFn: fakeSpawn,
      resolveWinNativeCommandFn: async () => ({ file: 'custom-tool', prefixArgs: [], args: ['safe', 'bad&cmd'], viaCmd: false, source: 'direct' }),
      resolveMcpCommandWinFn: async () => ({ file: 'C:\\Tools\\custom-tool.cmd', viaCmd: true }),
    },
  );
  assert.equal(initWinErr.ok, false);
  assert.equal(initWinErr.status, 'error');
  assert.match(initWinErr.detail, /不安全字符/);
  assert.equal(calls.length, 2, 'probeStdioInitialize 拦截危险元字符时绝不得触发 spawn');
});

await check('5.3 端到端 HTTP GET /api/mcp/:name/ping 接管 CLI Not checked（握手成功 + directNet1 proxyUsed / 阶段2镜像重试 / unknown / error）', async () => {
  if (process.platform === 'win32') return;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, 'cgui-r360-unit-not-checked-')));
  // 启动一个本地真实 HTTP 代理，供验证 directNet1.proxyUsed 独立接管（仅放在 cfg.env，不在外层 process.env）
  const proxySrv = trackSockets(net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      sock.end();
    });
  }));
  const proxyPort = await listenServer(proxySrv);
  try {
    const fakeBin = path.join(dir, 'bin');
    const cfgDir = path.join(dir, 'claude-cfg');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });

    // 空 scutil 避免读到宿主机系统代理
    fs.writeFileSync(path.join(fakeBin, 'scutil'), '#!/bin/sh\necho "<dictionary> {}"\n', { mode: 0o755 });

    // 假 claude CLI：对任意 mcp get 固定返回 CLI 2.1.358 `Status: - Not checked`；
    // 对 mcp remove 刻意把带凭据的错误打到 stderr 并以退出码 1 失败，供验证 PUT /disable 凭据脱敏；
    // 若被 GET /config 受限态误调用则写入哨兵文件以检出回归。
    const cliSentinel = path.join(dir, 'cli-called.flag');
    const fakeClaude = path.join(fakeBin, 'claude');
    fs.writeFileSync(fakeClaude, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.358 (Claude Code)"; exit 0; fi
if [ "$1" = "mcp" ] && [ "$2" = "get" ]; then
  if [ "$3" = "restricted-miss-srv" ]; then
    echo "called" > "${cliSentinel}"
  fi
  if [ "$3" = "disable-secret-srv" ]; then
    echo "disable-secret-srv:"
    echo "  Scope: User config"
    echo "  Type: http"
    echo "  URL: https://toku:tokp9999@mcp.example.test/sse"
    echo "  Status: ✔ Connected"
    exit 0
  fi
  echo "$3:"
  echo "  Scope: User config"
  echo "  Type: stdio"
  echo "  Status: - Not checked"
  exit 0
fi
if [ "$1" = "mcp" ] && [ "$2" = "remove" ] && [ "$3" = "disable-secret-srv" ]; then
  echo "remove failed via https://toku:tokp9999@mcp.example.test/sse proxy=http://puser:ppass888@127.0.0.1:${proxyPort}" >&2
  exit 1
fi
exit 0
`, { mode: 0o755 });

    // 假 stdio MCP 脚本：
    // - ok-srv：立即完成 JSON-RPC initialize 握手
    // - mirror-srv（通过假 npx 启动）：无 npm_config_registry 时向 stderr 写 ETIMEDOUT 并立刻退出（验证 close 完整收 stderr），
    //   注入国内镜像后握手成功
    // - err-srv：写 stderr 并以退出码 2 退出
    const mcpWorker = path.join(dir, 'mcp-worker.mjs');
    fs.writeFileSync(mcpWorker, `
import readline from 'node:readline';
const mode = process.argv[2] || 'ok';
if (mode === 'mirror' && !process.env.npm_config_registry) {
  process.stderr.write('request to https://registry.npmjs.org failed, reason: ETIMEDOUT\\n');
  process.exit(1);
}
if (mode === 'err') {
  process.stderr.write('fatal startup error: invalid argument --broken\\n');
  process.exit(2);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.id === 1 && msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: mode, version: '1.0.0' } } }) + '\\n');
    }
  } catch {}
});
`, 'utf8');

    const fakeNpx = path.join(fakeBin, 'npx');
    fs.writeFileSync(fakeNpx, `#!/bin/sh\nexec "${process.execPath}" "${mcpWorker}" "$@"\n`, { mode: 0o755 });

    // 写入 ~/.claude.json（CLAUDE_CONFIG_DIR/.claude.json）：含 ok-srv（cfg.env 带存活代理）、mirror-srv、err-srv，刻意不含 missing-cfg-srv
    fs.writeFileSync(path.join(cfgDir, '.claude.json'), JSON.stringify({
      mcpServers: {
        'ok-srv': {
          command: fakeNpx,
          args: ['ok'],
          env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
        },
        'mirror-srv': {
          command: fakeNpx,
          args: ['mirror'],
          env: {},
        },
        'err-srv': {
          command: fakeNpx,
          args: ['err'],
          env: {},
        },
      },
    }, null, 2));

    // 在完全隔离的短生命周期子进程中挂载 mcpRouter 并请求 4 个场景
    const runnerScript = path.join(dir, 'run-e2e.mjs');
    fs.writeFileSync(runnerScript, `
import net from 'node:net';
// 仅在白盒测试子进程内屏蔽宿主机常用代理端口，确保本机开着 Clash 时仍能稳定实测无代理 -> 阶段 2 国内镜像重试
const BLOCKED_HOST_PROXY_PORTS = new Set([7890, 7897, 1087, 8889, 8118, 10809]);
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function patchedConnect(...args) {
  const first = args[0];
  const opt = Array.isArray(first) ? first[0] : first;
  const port = typeof opt === 'object' && opt ? Number(opt.port) : Number(opt);
  if (BLOCKED_HOST_PROXY_PORTS.has(port)) {
    queueMicrotask(() => this.destroy(Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' })));
    return this;
  }
  return origConnect.apply(this, args);
};
import http from 'node:http';
import express from ${JSON.stringify(path.join(ROOT, 'node_modules/express/index.js'))};
import mcpRouter from ${JSON.stringify(path.join(ROOT, 'server/routes/mcp.js'))};
import { setActiveManagedTunnel } from ${JSON.stringify(path.join(ROOT, 'server/services/auth.js'))};
import { clearLocalProxyCache } from ${JSON.stringify(path.join(ROOT, 'server/routes/version-check.js'))};

clearLocalProxyCache();
const app = express();
app.use(express.json());
app.use('/api', mcpRouter);
const server = app.listen(0, '127.0.0.1', async () => {
  const { port } = server.address();
  const base = 'http://127.0.0.1:' + port;
  const get = async (p) => {
    const r = await fetch(base + p);
    return { status: r.status, body: await r.json() };
  };
  try {
    const rOk = await get('/api/mcp/ok-srv/ping');
    const rMirror = await get('/api/mcp/mirror-srv/ping');
    const rUnknown = await get('/api/mcp/missing-cfg-srv/ping');
    const rErr = await get('/api/mcp/err-srv/ping');
    // 公网受限态（托管隧道 standard 档 Host）访问不存在的 /config 须直接 404 且零 CLI 调用
    setActiveManagedTunnel({ hostname: 'demo.trycloudflare.com', accessProfile: 'standard' });
    const rRestrCfg = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/mcp/restricted-miss-srv/config',
        method: 'GET',
        headers: { Host: 'demo.trycloudflare.com', 'cf-ray': 'test-ray-1' },
      }, (res) => {
        let txt = '';
        res.on('data', (c) => { txt += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(txt || '{}') }));
      });
      req.on('error', reject);
      req.end();
    });
    setActiveManagedTunnel(null);
    // 本机 PUT /disable 失败时 stderr 中 URL 凭据与代理凭据均须脱敏
    const rDisableRes = await fetch(base + '/api/mcp/disable-secret-srv/disable', { method: 'PUT' });
    const rDisable = { status: rDisableRes.status, body: await rDisableRes.json() };
    process.stdout.write(JSON.stringify({ rOk, rMirror, rUnknown, rErr, rRestrCfg, rDisable }));
  } finally {
    server.close(() => process.exit(0));
  }
});
`, 'utf8');

    const { stdout } = await execFileP(process.execPath, [runnerScript], {
      timeout: 30_000,
      env: {
        HOME: dir,
        CLAUDE_CONFIG_DIR: cfgDir,
        PATH: `${fakeBin}:/usr/bin:/bin`,
        // 隔离 scutil / 代理环境，避免宿主机代理干扰 mirror-srv 走阶段 2 镜像
        NO_PROXY: '127.0.0.1,localhost,::1',
      },
    });
    const out = JSON.parse(stdout);

    // 1. Not checked 握手成功且 proxyUsed 取自 directNet1（cfg.env 中的代理）
    assert.equal(out.rOk.status, 200);
    assert.equal(out.rOk.body.status, 'ok');
    assert.equal(out.rOk.body.viaMirror, false);
    assert.equal(out.rOk.body.proxyUsed, `http://127.0.0.1:${proxyPort}`, 'Not checked 直连路径 proxyUsed 须取自 directNet1');

    // 2. Not checked 阶段 1 ETIMEDOUT（close 完整排空 stderr）后自动阶段 2 国内镜像重试成功
    assert.equal(out.rMirror.status, 200);
    assert.equal(out.rMirror.body.status, 'ok', `阶段 2 镜像重试须连通: ${JSON.stringify(out.rMirror.body)}`);
    assert.equal(out.rMirror.body.viaMirror, true);
    assert.equal(out.rMirror.body.proxyUsed, null);

    // 3. Not checked 无本地 cfg 时返回 200 { status: "unknown" }
    assert.equal(out.rUnknown.status, 200);
    assert.equal(out.rUnknown.body.status, 'unknown');
    assert.equal(out.rUnknown.body.detail, 'folder-not-trusted');

    // 4. Not checked 终局失败不重试且完整保留 stderr 收口为 status: "error"
    assert.equal(out.rErr.status, 200);
    assert.equal(out.rErr.body.status, 'error');
    assert.equal(out.rErr.body.viaMirror, false);
    assert.match(out.rErr.body.stderr || '', /invalid argument --broken/);

    // 5. 公网受限 GET /api/mcp/:name/config 未命中本地直接 404 且零 CLI 调用
    assert.equal(out.rRestrCfg.status, 404);
    assert.equal(fs.existsSync(cliSentinel), false, '受限态未命中本地配置时绝不得调用 CLI');

    // 6. PUT /api/mcp/:name/disable 报错文本中的 URL 凭据必须脱敏
    assert.equal(out.rDisable.status, 500);
    assert.equal(String(out.rDisable.body?.error || '').includes('tokp9999'), false, 'disable 报错不得泄露 URL 凭据');
    assert.match(String(out.rDisable.body?.error || ''), /\[REDACTED\]/);
  } finally {
    await closeServer(proxySrv);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`check-r360-mcp-installer-hardening: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
