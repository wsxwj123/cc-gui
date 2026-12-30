#!/usr/bin/env node
// r360-mcp-installer-hardening 白盒单元测试（覆盖随包包装脚本与坏包 PATH 降级、单源清单与校验、
// 零外网代理探针/清理/脱敏/NO_PROXY/私服保护/国内镜像策略、Windows 原生执行与 cmd.exe 防注入、
// 双引号无损转义往返与 OAuth 精确判定）。
// Run: node tests/unit/check-r360-mcp-installer-hardening.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
} from '../../server/utils/mcp-network-env.js';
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
  normalizeMcpFormInput,
  normalizeWinStdioCommand,
  parseCommandLine,
  redactSecretValues,
  resolveWinNativeCommand,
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
  for (const bad of ['', '   ', './rel', '../up', '~/Desktop', '-y', 'C:relative', '/bad\npath', '/bad\0path']) {
    assert.equal(isAbsoluteFsPath(bad), false, `非法路径应拒: ${JSON.stringify(bad)}`);
  }

  // Filesystem 在 Windows node.exe + npx-cli.js 形态下准确跳过 args[0] 提取目录并校验全部目录
  const fsTpl = findBuiltinMcp('filesystem');
  assert.deepEqual(
    extractBuiltinArgDirectories(fsTpl, 'C:\\rt\\bin\\node.exe', ['C:\\rt\\bin\\node_modules\\npm\\bin\\npx-cli.js', '-y', '@modelcontextprotocol/server-filesystem', 'D:\\R&D\\My Docs']),
    ['D:\\R&D\\My Docs'],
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
  // 场景 A：npx 遇 dead HTTP + alive ALL_PROXY=socks5://，无本机 HTTP 代理 → 剥离死代理、hadLiveProxy=false、开放国内镜像、强制 NO_PROXY
  const netA = await buildMcpNetworkEnv({
    baseEnv: {
      HTTP_PROXY: 'http://127.0.0.1:19991',
      HTTPS_PROXY: 'socks5://127.0.0.1:1080',
      ALL_PROXY: 'socks5://127.0.0.1:1080',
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
  assert.equal(netA.env.ALL_PROXY, 'socks5://127.0.0.1:1080');
  assert.equal(netA.env.NO_PROXY, mergeLoopbackNoProxy('corp.local'));
  assert.equal(netA.env.no_proxy, undefined, 'Windows 仅写单一规范大写 NO_PROXY 键');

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
  const r2 = await normalizeWinStdioCommand(
    'C:\\OldApp\\vendor\\bundled-runtime\\bin\\node.exe',
    ['C:\\OldApp\\vendor\\bundled-runtime\\bin\\node_modules\\npm\\bin\\npx-cli.js', '-y', 'pkg'],
    {
      platform: 'win32',
      existsSync: () => false,
      resolveBundledNpmCliScriptFn: () => bundledNpm,
    },
  );
  assert.equal(r2.command, bundledNpm.nodePath);
  assert.deepEqual(r2.args, [bundledNpm.cliScript, '-y', 'pkg']);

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
});

await check('4.5 CI 配置 .github/workflows/tauri.yml 与 public-build.cjs 均已启用 --verify-only --smoke', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'tauri.yml'), 'utf8');
  const pub = fs.readFileSync(path.join(ROOT, 'scripts', 'public-build.cjs'), 'utf8');
  assert.ok(yml.includes('--verify-only --smoke'), 'tauri.yml 须追加 --smoke 自检');
  assert.ok(pub.includes("'--verify-only', '--smoke'"), 'public-build.cjs 须追加 --smoke 自检');
});

console.log(`check-r360-mcp-installer-hardening: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
