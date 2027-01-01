#!/usr/bin/env node
// r326 内置核心运行环境 — 白盒单元测试与自动守卫
// Run: node tests/unit/check-r326-bundled-runtime.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Readable } from 'node:stream';
import { execFileSync, spawnSync } from 'node:child_process';
import { inferResourcesRoot } from '../../server/utils/resources-root.js';
import {
  atomicSwapDir,
  collectManagedFiles,
  extract7zSfxSafely,
  extractTarBufferSafely,
  extractZipSafely,
  isDirectCliEntry,
  parsePaxRecords,
  parseTarOctal,
  runPostSignSmokeTests,
  unixNpmWrapperContent,
  verifyBinaryArch,
} from '../../scripts/prepare-bundled-runtime.mjs';
import {
  MAX_MANIFEST_BYTES,
  applyBundledToolchainEnv,
  filterPathDirs,
  getLocalToolchainDiagnostics,
  getToolchainEnvSnapshot,
  isSafeRelativeManifestPath,
  parseSafeJsonObject,
  readAndValidateManifest,
  resolveBundledTool,
  resolveSystemToolFromPath,
  verifyPathChainFromAnchor,
} from '../../server/utils/bundled-tools.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const tmpBase = fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : os.tmpdir();

function withTmp(tag, fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, `cgui-r326-unit-${tag}-`)));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── 1. 锁文件与静态源码自动守卫 ─────────────────────────────────────────────
{
  const lockPath = path.join(ROOT, 'vendor', 'bundled-runtime.lock.json');
  const lock = parseSafeJsonObject(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(lock.version, 1, 'lock version 须为 1');
  for (const target of ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']) {
    const tools = lock.targets?.[target];
    assert.ok(tools && typeof tools === 'object', `缺少目标 ${target}`);
    for (const [name, entry] of Object.entries(tools)) {
      assert.match(entry.version, /^\d+\.\d+\.\d+/, `${target}.${name} 须为固定 semver`);
      assert.doesNotMatch(entry.version, /latest/i, `${target}.${name} 禁 latest`);
      assert.match(entry.sha256, /^[0-9a-f]{64}$/, `${target}.${name} sha256 须为 64-hex 小写`);
      assert.doesNotMatch(entry.sha256, /^([0-9a-f])\1{63}$|placeholder|todo/i, `${target}.${name} 禁占位哈希`);
      for (const uStr of [entry.url, ...(entry.mirrors || [])]) {
        const u = new URL(uStr);
        assert.equal(u.protocol, 'https:', `${target}.${name} URL 仅允许 https`);
        assert.equal(u.username, '', `${target}.${name} URL 禁含用户名`);
        assert.equal(u.password, '', `${target}.${name} URL 禁含密码`);
      }
      if (/gpl|msys/i.test(entry.license)) {
        assert.ok(entry.sourceUrl && entry.writtenOffer, `${target}.${name} GPLv2/MSYS2 必带 sourceUrl 与 writtenOffer`);
      }
    }
  }
  assert.equal(lock.targets['win32-arm64'].cloudflared.emulated, true, 'win32-arm64 cloudflared 须显式标 emulated: true');
  for (const target of ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']) {
    assert.match(lock.targets[target].node.npmVersion || '', /^\d+\.\d+\.\d+/, `${target}.node 须声明 npmVersion`);
  }
}

{
  const prepSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), 'utf8');
  assert.equal(prepSrc.includes('--allow-empty-hashes'), false, '准备脚本禁含 --allow-empty-hashes');
  assert.equal(prepSrc.includes('Expand-Archive'), false, '准备脚本禁使用黑盒 Expand-Archive');
  assert.equal(/redirect\s*:\s*['"]follow['"]/.test(prepSrc), false, '准备脚本禁使用自动跟随重定向');
  assert.equal(prepSrc.includes("'-tJvf'"), false, 'F2: 禁保留脆性 -tJvf 文本预检分支');
  assert.equal(/catch\s*\(err\)\s*\{[^}]*rmSync\(destPath/.test(prepSrc), false, 'F5: downloadToFileWithLimit catch 禁删既有 destPath');
  assert.ok(prepSrc.includes("fields.Encrypted === '+'"), 'M5: 7z 须拒加密条目');
  assert.ok(prepSrc.includes("assertNoSymlinkChain(p, '7z 解压工具')"), 'M5: findTrustedSevenZip 须检查父链符号链');
  assert.ok(prepSrc.includes('THIRD_PARTY_RUNTIME_NOTICES.md'), 'M6: 须生成第三方许可声明');
  assert.ok(prepSrc.includes('lockTargetSha256'), 'M7: 清单须含锁配置摘要 lockTargetSha256');
  assert.ok(prepSrc.includes("entries.includes('.partial')"), 'M7: .partial 须精确匹配');

  const indexSrc = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.ok(indexSrc.includes('getToolchainEnvSnapshot()'), 'M3: expandClaudePath 须显式调 getToolchainEnvSnapshot()');
  assert.ok(indexSrc.includes('filterPathDirs(process.env.PATH'), 'M3: expandClaudePath 须过滤已有 PATH 非法相对段');

  const pubSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'public-build.cjs'), 'utf8');
  assert.ok(pubSrc.includes('verifyNestedCuaDriver'), 'M8: public-build 须核对 CuaDriver.app');
  assert.ok(pubSrc.includes('打包产物缺少随包运行时目录'), 'M8: 缺运行时目录须硬失败');

  const ymlFull = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'tauri.yml'), 'utf8');
  assert.ok(ymlFull.includes('Verify macOS bundle and runtime'), 'M8: tauri.yml 须含 macOS 打包后只读验核步骤');
  assert.ok(ymlFull.includes('set -euo pipefail'), 'M8: DMG/验核步骤须设 set -euo pipefail');

  // R2 静态守卫
  const chatSrc = fs.readFileSync(path.join(ROOT, 'server', 'routes', 'chat.js'), 'utf8');
  assert.ok(chatSrc.includes('cleanChildEnv({ workspaceCwd: workingDir })'), 'R2: chat.js 主聊天入口须传 workspaceCwd');
  assert.ok(chatSrc.includes('cleanChildEnv({ workspaceCwd: slot?.cwd || null })'), 'R2: chat.js 2179 须透传 slot.cwd');
  const childEnvSrc = fs.readFileSync(path.join(ROOT, 'server', 'utils', 'child-env.js'), 'utf8');
  assert.ok(/CLAUDE_CODE_\/i/.test(childEnvSrc) && /CLAUDE_AGENT_\/i/.test(childEnvSrc), 'R2: child-env.js 须大小写不敏感剥离宿主键');
  assert.ok(prepSrc.includes('/usr/bin/codesign'), 'R2: signMacBinaries 须使用 /usr/bin/codesign');
  assert.ok(pubSrc.includes('vEnt.status !== 0') && pubSrc.includes('nEnt.status !== 0'), 'R2: public-build 须检查 codesign entitlements 退出码');

  const plist = fs.readFileSync(path.join(ROOT, 'src-tauri', 'entitlements-node.plist'), 'utf8');
  const keys = [...plist.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]).sort();
  assert.deepEqual(keys, [
    'com.apple.security.cs.allow-jit',
    'com.apple.security.cs.disable-library-validation',
  ], 'entitlements-node.plist 仅允许最小必需两项');

  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'tauri.yml'), 'utf8');
  assert.equal(/hdiutil\s+resize[^\n]*300m/.test(yml), false, 'tauri.yml 禁保留硬编码 resize 300m');
  assert.equal(/hdiutil\s+resize[^\n]*\|\|\s*true/.test(yml), false, 'tauri.yml 禁保留 hdiutil resize || true');
  assert.ok(yml.includes('vendor/.runtime-cache'), 'tauri.yml 应缓存 vendor/.runtime-cache');
  assert.ok(yml.includes('Prepare bundled runtime'), 'tauri.yml 应包含 Prepare bundled runtime 步骤');
  assert.equal(yml.includes('运行机器需已安装 Node.js 20+'), false, 'Release 文案不应再要求预装 Node.js 20+');

  // 确认 cu-driver 与 media/darwin 均已复用 shared resources-root
  const cuSrc = fs.readFileSync(path.join(ROOT, 'server', 'computer-use', 'cu-driver.js'), 'utf8');
  const mediaSrc = fs.readFileSync(path.join(ROOT, 'server', 'services', 'media', 'darwin.js'), 'utf8');
  assert.ok(cuSrc.includes('resources-root.js'), 'cu-driver.js 须复用 resources-root.js');
  assert.ok(mediaSrc.includes('resources-root.js'), 'media/darwin.js 须复用 resources-root.js');

  // 守卫：全仓无任何调用方在 cleanChildEnv() 返回后通过对象展开覆盖 PATH 或 CLAUDE_CODE_GIT_BASH_PATH
  const walkJs = (dir, out = []) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkJs(full, out);
      else if (ent.name.endsWith('.js')) out.push(full);
    }
    return out;
  };
  for (const file of walkJs(path.join(ROOT, 'server'))) {
    if (file.endsWith(path.join('utils', 'child-env.js')) || file.endsWith(path.join('utils', 'bundled-tools.js'))) continue;
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(
      /\{\s*\.\.\.(?:opts|options|env)?[^\n}]*cleanChildEnv\(\)[^}]*\b(?:PATH|CLAUDE_CODE_GIT_BASH_PATH)\b/.test(text),
      false,
      `${path.relative(ROOT, file)} 禁止在 cleanChildEnv() 展开后覆盖 PATH 或 CLAUDE_CODE_GIT_BASH_PATH`,
    );
  }
}

// ── 2. resources-root 跨平台测试 ─────────────────────────────────────────────
{
  assert.equal(inferResourcesRoot('/App.app/Contents/Resources/_up_/server/computer-use', ['server', 'computer-use']), '/App.app/Contents/Resources');
  assert.equal(inferResourcesRoot('/_up_/server/computer-use', ['server', 'computer-use']), '/');
  assert.equal(inferResourcesRoot('C:\\Users\\a\\AppData\\Local\\CC-GUI\\_up_\\server\\utils', ['server', 'utils']), 'C:\\Users\\a\\AppData\\Local\\CC-GUI');
  assert.equal(inferResourcesRoot('/App.app/Contents/Resources/server/services/media', ['server', 'services', 'media'], { allowDirectContentsResources: true }), '/App.app/Contents/Resources');
  assert.equal(inferResourcesRoot('/App.app/Contents/Resources/server/services/media', ['server', 'services', 'media']), null);
  assert.equal(inferResourcesRoot('/repo/server/utils', ['server', 'utils']), null);
}

// ── 3. bundled-tools 白盒校验 ───────────────────────────────────────────────
{
  assert.equal(isSafeRelativeManifestPath('bin/node'), true);
  assert.equal(isSafeRelativeManifestPath('git/cmd/git.exe'), true);
  for (const bad of ['', '../x', './x', '/abs', 'a\\b', 'C:foo', 'a:ads', 'bin/CON', 'bin/NUL.txt', 'bin/a.', 'bin/a ', 'bin/a\x01b']) {
    assert.equal(isSafeRelativeManifestPath(bad), false, `非法清单路径应拒: ${JSON.stringify(bad)}`);
  }

  assert.throws(() => parseSafeJsonObject('{"__proto__":{"x":1}}'));
  assert.throws(() => parseSafeJsonObject('{"constructor":{"x":1}}'));
  assert.throws(() => parseSafeJsonObject('{"prototype":{"x":1}}'));
  assert.deepEqual(parseSafeJsonObject('{"ok":true}'), { ok: true });
}

withTmp('anchor', (tmp) => {
  const anchor = path.join(tmp, 'Resources');
  const rtDir = path.join(anchor, '_up_', 'vendor', 'bundled-runtime');
  fs.mkdirSync(path.join(rtDir, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(rtDir, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
  const nodeBuf = Buffer.from('#!/bin/sh\necho v22.24.0\n');
  const npmCli = Buffer.from('#!/usr/bin/env node\n');
  fs.writeFileSync(path.join(rtDir, 'bin', 'node'), nodeBuf, { mode: 0o755 });
  fs.writeFileSync(path.join(rtDir, 'bin', 'npm'), unixNpmWrapperContent('npm'), { mode: 0o755 });
  fs.writeFileSync(path.join(rtDir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), npmCli, { mode: 0o755 });
  fs.symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', path.join(rtDir, 'bin', 'npm-link'));

  const manifest = {
    schemaVersion: 1,
    target: `${(process.platform === 'darwin' || process.platform === 'win32') ? process.platform : 'darwin'}-${process.arch}`,
    generatedAt: '2026-12-28T00:00:00Z',
    signatureMode: 'none',
    npmVersion: '10.9.0',
    tools: {
      node: { version: '22.24.0', license: 'MIT', emulated: false, entry: 'bin/node' },
    },
    files: [
      { path: 'bin/node', size: nodeBuf.length, sha256: sha256(nodeBuf), executable: true },
    ],
  };
  fs.writeFileSync(path.join(rtDir, 'manifest.json'), JSON.stringify(manifest));

  const mOk = readAndValidateManifest(anchor, ['_up_', 'vendor', 'bundled-runtime']);
  assert.equal(mOk.ok, true);

  // 包内相对软链在 verifyPathChainFromAnchor 显式授权时放行
  if (process.platform !== 'win32') {
    const npmCheck = verifyPathChainFromAnchor(anchor, ['_up_', 'vendor', 'bundled-runtime', 'bin', 'npm-link'], {
      allowTerminalRelativeSymlinkRoot: path.join(rtDir, 'lib', 'node_modules', 'npm'),
      expectExecutable: true,
    });
    assert.equal(npmCheck.ok, true, '包内相对软链 npm-link 应放行');

    // 越界软链必须拒绝
    fs.symlinkSync('/etc/hosts', path.join(rtDir, 'bin', 'evil'));
    const evilCheck = verifyPathChainFromAnchor(anchor, ['_up_', 'vendor', 'bundled-runtime', 'bin', 'evil'], {
      allowTerminalRelativeSymlinkRoot: path.join(rtDir, 'lib', 'node_modules', 'npm'),
    });
    assert.equal(evilCheck.ok, false, '越界软链必须拒绝');
  }

  // 当 execPath 与内置 node 一致且无回退标志 → bundled: true
  const nodeReal = fs.realpathSync(path.join(rtDir, 'bin', 'node'));
  const snapBundled = getToolchainEnvSnapshot({
    resourcesDir: anchor,
    execPath: nodeReal,
    env: {},
  });
  assert.equal(snapBundled.nodeMeta.bundled, true);
  assert.equal(snapBundled.nodeMeta.via, 'bundled');
  assert.equal(snapBundled.toolchain.node.source, 'bundled');

  const diagBundled = getLocalToolchainDiagnostics({
    resourcesDir: anchor,
    execPath: nodeReal,
    env: {},
    home: tmp,
  });
  assert.equal(diagBundled.tools.node.status, 'ready');
  assert.equal(diagBundled.tools.node.path.startsWith('~'), true, '主目录下路径必须脱敏为 ~');

  // 当 CGUI_BUNDLED_NODE_FALLBACK=1 → node/npm/npx 跳过内置，诊断标 fallback_system，且系统 Node 目录在 PATH 最前
  const snapFb = getToolchainEnvSnapshot({
    resourcesDir: anchor,
    execPath: '/usr/local/bin/node',
    env: { CGUI_BUNDLED_NODE_FALLBACK: '1', CGUI_BUNDLED_NODE_FALLBACK_REASON: 'early_exit' },
  });
  assert.equal(snapFb.nodeMeta.bundled, false);
  assert.equal(snapFb.nodeMeta.source, 'system');
  assert.equal(resolveBundledTool('node', {
    resourcesDir: anchor,
    execPath: nodeReal,
    env: { CGUI_BUNDLED_NODE_FALLBACK: '1' },
  }), null);
  const diagFb = getLocalToolchainDiagnostics({
    resourcesDir: anchor,
    execPath: '/usr/local/bin/node',
    env: { CGUI_BUNDLED_NODE_FALLBACK: '1', CGUI_BUNDLED_NODE_FALLBACK_REASON: 'early_exit' },
    home: tmp,
  });
  assert.equal(diagFb.tools.node.status, 'fallback_system');
  assert.equal(diagFb.tools.node.reason, 'early_exit');
  assert.notEqual(diagFb.status, 'ready');

  const mergedEnv = { PATH: '/usr/bin' };
  applyBundledToolchainEnv(mergedEnv, {
    resourcesDir: anchor,
    execPath: '/opt/sys/bin/node',
    runtimeEnv: { CGUI_BUNDLED_NODE_FALLBACK: '1', CGUI_BUNDLED_NODE_FALLBACK_REASON: 'early_exit' },
    settingsEnv: { PATH: '/custom/bin' },
  });
  const parts = mergedEnv.PATH.split(':');
  assert.equal(parts[0], '/opt/sys/bin', '回退态系统 Node 目录必须置于内置 bin 之前');
  assert.equal(parts[1], path.join(rtDir, 'bin'));
  assert.ok(parts.indexOf('/custom/bin') < parts.indexOf('/usr/bin'));

  // 超过 1 MiB 的清单拒绝
  fs.writeFileSync(path.join(rtDir, 'manifest.json'), JSON.stringify({ ...manifest, pad: 'x'.repeat(MAX_MANIFEST_BYTES) }));
  const mHuge = readAndValidateManifest(anchor, ['_up_', 'vendor', 'bundled-runtime']);
  assert.equal(mHuge.ok, false);
  assert.equal(mHuge.reason, 'manifest_too_large');
});

// ── 4. Windows PATH 过滤、CLAUDE_CODE_GIT_BASH_PATH 与工作区防劫持 ──────────
{
  const winDirs = filterPathDirs(
    ';.;..;rel\\dir;"C:\\Program Files\\nodejs";"unclosed;a"b";\\\\server\\share;\\\\?\\C:\\bad;C:\\ws\\proj\\sub;C:\\Windows\\System32;c:\\windows\\system32',
    { platform: 'win32', workspaceCwd: 'C:\\ws\\proj' },
  );
  assert.deepEqual(winDirs, ['C:\\Program Files\\nodejs', 'C:\\Windows\\System32']);

  const mockEnv = { Path: 'C:\\Windows\\System32', PATH: 'C:\\Users\\a\\bin' };
  applyBundledToolchainEnv(mockEnv, {
    platform: 'win32',
    resourcesDir: 'C:\\NoSuchResources',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    settingsEnv: { CLAUDE_CODE_GIT_BASH_PATH: '   ' },
    lstatFn: () => null,
  });
  assert.equal(Object.keys(mockEnv).filter((k) => k.toLowerCase() === 'path').length, 1, 'Windows PATH 必须合并为单一规范键');
  assert.equal(mockEnv.NoDefaultCurrentDirectoryInExePath, '1');
  assert.equal(mockEnv.CLAUDE_CODE_GIT_BASH_PATH, undefined);

  const mockEnvKeep = { PATH: 'C:\\Windows\\System32' };
  applyBundledToolchainEnv(mockEnvKeep, {
    platform: 'win32',
    resourcesDir: 'C:\\NoSuchResources',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    settingsEnv: { CLAUDE_CODE_GIT_BASH_PATH: 'D:\\CustomGit\\bin\\bash.exe' },
    lstatFn: () => null,
  });
  assert.equal(mockEnvKeep.CLAUDE_CODE_GIT_BASH_PATH, 'D:\\CustomGit\\bin\\bash.exe', '非空用户 CLAUDE_CODE_GIT_BASH_PATH 必须原样保留');
}

withTmp('ws-hijack', (tmp) => {
  const ws = path.join(tmp, 'ws');
  const ext = path.join(tmp, 'ext');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(ext, { recursive: true });
  fs.writeFileSync(path.join(ws, 'rg'), '#!/bin/sh\necho bad\n', { mode: 0o755 });
  fs.writeFileSync(path.join(ext, 'rg'), '#!/bin/sh\necho good\n', { mode: 0o755 });
  const hit = resolveSystemToolFromPath('rg', {
    env: { PATH: `${ws}:${ext}` },
    workspaceCwd: ws,
  });
  assert.equal(hit?.path, path.join(ext, 'rg'), '系统 PATH 探测必须跳过工作区目录');
});

// ── 5. R1 回归单测（F1/F2/F3/F5/F6/M4/M7） ─────────────────────────────────
// [F1 / r360] macOS bin/npm、bin/npx 实体 #!/bin/sh 包装脚本打包与 --verify-only（拒软链、解引用残骸与篡改 cli.js）
if (process.platform !== 'win32') {
  withTmp('f1-npm-wrapper', (tmp) => {
    const stage = path.join(tmp, 'stage');
    fs.mkdirSync(path.join(stage, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(stage, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(stage, 'licenses'), { recursive: true });
    const nodeContent = Buffer.from('#!/bin/sh\necho v22.24.0\n');
    const npmCli = Buffer.from('#!/usr/bin/env node\nconsole.log("10.9.9");\n');
    const npmWrapper = unixNpmWrapperContent('npm');
    fs.writeFileSync(path.join(stage, 'bin', 'node'), nodeContent, { mode: 0o755 });
    fs.writeFileSync(path.join(stage, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), npmCli, { mode: 0o755 });
    fs.writeFileSync(path.join(stage, 'bin', 'npm'), npmWrapper, { mode: 0o755 });
    fs.writeFileSync(path.join(stage, 'licenses', 'THIRD_PARTY_RUNTIME_NOTICES.md'), '# notices\n');
    // 非 .partial 的包含 partial 字样文件不应误判为部分产物
    fs.writeFileSync(path.join(stage, 'partial-notes.txt'), 'ok\n');

    const tools = {
      node: { name: 'node', version: '22.24.0', license: 'MIT', emulated: false, requiredFiles: ['bin/node', 'bin/npm'] },
    };
    const { files, npmEntries } = collectManagedFiles(stage, tools, 'darwin');
    assert.equal(files.some((f) => f.path.includes('node_modules/npm/')), false, 'manifest.files 禁含 node_modules/npm/');
    assert.equal(files.some((f) => f.path === 'bin/npm'), true, '实体包装脚本 bin/npm 须写入 manifest.files');
    assert.equal(npmEntries.npm.sha256, sha256(npmCli), 'npmEntries 须记录底层实体入口哈希');

    const partialNotesBuf = Buffer.from('ok\n');
    const manifestFilesWithNotes = [
      ...files,
      { path: 'partial-notes.txt', size: partialNotesBuf.length, sha256: sha256(partialNotesBuf), executable: false },
    ];
    const validManifest = {
      schemaVersion: 1,
      target: `${(process.platform === 'darwin' || process.platform === 'win32') ? process.platform : 'darwin'}-${process.arch}`,
      generatedAt: '2026-12-28T00:00:00Z',
      signatureMode: 'none',
      npmVersion: '10.9.9',
      tools: { node: { version: '22.24.0', license: 'MIT', emulated: false, entry: 'bin/node', npmEntries } },
      files: manifestFilesWithNotes,
    };
    fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(validManifest));
    const vOk = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), '--verify-only', '--out-dir', stage], { encoding: 'utf8' });
    assert.equal(vOk.status, 0, `F1 verify-only 应通过: ${vOk.stderr}`);

    // 符号链 bin/npm 须被 --verify-only 硬拒
    fs.rmSync(path.join(stage, 'bin', 'npm'), { force: true });
    fs.symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', path.join(stage, 'bin', 'npm'));
    const vSym = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), '--verify-only', '--out-dir', stage], { encoding: 'utf8' });
    assert.notEqual(vSym.status, 0, 'F1 符号链 bin/npm 必须被 verify-only 拒绝');

    // 解引用残骸 require('../lib/cli.js') 覆盖 bin/npm 须被 --verify-only 硬拒
    fs.rmSync(path.join(stage, 'bin', 'npm'), { force: true });
    const brokenDeref = Buffer.from("#!/usr/bin/env node\nrequire('../lib/cli.js')(process)\n");
    fs.writeFileSync(path.join(stage, 'bin', 'npm'), brokenDeref, { mode: 0o755 });
    const vDeref = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), '--verify-only', '--out-dir', stage], { encoding: 'utf8' });
    assert.notEqual(vDeref.status, 0, 'F1 解引用残骸 bin/npm 必须被 verify-only 拒绝');

    // 恢复包装脚本后篡改 npm-cli.js，--verify-only 须失败
    fs.writeFileSync(path.join(stage, 'bin', 'npm'), npmWrapper, { mode: 0o755 });
    fs.writeFileSync(path.join(stage, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), '#!/usr/bin/env node\nconsole.log("pwn");\n', { mode: 0o755 });
    const vBad = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), '--verify-only', '--out-dir', stage], { encoding: 'utf8' });
    assert.notEqual(vBad.status, 0, 'F1 篡改 npm-cli.js 后 verify-only 须失败');

    // M7: 空 files 数组须被 verify-only 拒绝
    fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      target: `${(process.platform === 'darwin' || process.platform === 'win32') ? process.platform : 'darwin'}-${process.arch}`,
      generatedAt: '2026-12-28T00:00:00Z',
      signatureMode: 'none',
      tools: {},
      files: [],
    }));
    const vEmpty = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), '--verify-only', '--out-dir', stage], { encoding: 'utf8' });
    assert.notEqual(vEmpty.status, 0, 'M7 空 files 数组必须被 verify-only 拒绝');
  });
}

// [F3] PAX 多字节 UTF-8 字节偏移解析 + 截断 TAR 拒绝
{
  const makePax = (k, v) => {
    const body = ` ${k}=${v}\n`;
    const byteLen = Buffer.byteLength(body, 'utf8');
    let total = byteLen + String(byteLen).length;
    if (String(total).length !== String(byteLen).length) total = byteLen + String(total).length;
    return Buffer.from(`${total}${body}`, 'utf8');
  };
  const paxBuf = Buffer.concat([makePax('path', 'bin/中文工具-rg'), makePax('size', '42')]);
  const parsed = parsePaxRecords(paxBuf);
  assert.equal(parsed.path, 'bin/中文工具-rg', 'F3: PAX 多字节 UTF-8 路径解析不得错位');
  assert.equal(parsed.size, '42', 'F3: PAX size 字段须正确解析');

  await withTmpAsync('f3-trunc', async (tmp) => {
    const truncated = Buffer.alloc(100, 0x41);
    await assert.rejects(
      () => extractTarBufferSafely(Readable.from([truncated]), tmp, { maxExtractedBytes: 1024, maxEntries: 10 }),
      /截断|不完整/,
      'F3: 截断 TAR 归档必须拒绝',
    );
  });
}

// [F3] ZIP 空文件（compSize=0, method=0）提取正常且不泄露 fd，Windows 目录属性 0x0010 识别
async function withTmpAsync(tag, fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, `cgui-r326-unit-${tag}-`)));
  try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

await withTmpAsync('f3-zip', async (tmp) => {
  const buildStoredZip = (entries) => {
    const locals = [];
    const cds = [];
    let offset = 0;
    for (const e of entries) {
      const nb = Buffer.from(e.name, 'utf8');
      const data = e.data || Buffer.alloc(0);
      const lfh = Buffer.alloc(30);
      lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(0, 8);
      lfh.writeUInt32LE(data.length, 18); lfh.writeUInt32LE(data.length, 22); lfh.writeUInt16LE(nb.length, 26);
      const cdh = Buffer.alloc(46);
      cdh.writeUInt32LE(0x02014b50, 0); cdh.writeUInt16LE(20, 4); cdh.writeUInt16LE(20, 6);
      cdh.writeUInt16LE(0, 10); cdh.writeUInt32LE(data.length, 20); cdh.writeUInt32LE(data.length, 24);
      cdh.writeUInt16LE(nb.length, 28); cdh.writeUInt32LE(e.extAttr || 0, 38); cdh.writeUInt32LE(offset, 42);
      locals.push(lfh, nb, data);
      cds.push(cdh, nb);
      offset += lfh.length + nb.length + data.length;
    }
    const cdBuf = Buffer.concat(cds);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cdBuf, eocd]);
  };
  const zipPath = path.join(tmp, 'empty-and-windir.zip');
  fs.writeFileSync(zipPath, buildStoredZip([
    { name: 'winfolder', extAttr: 0x0010 },
    { name: 'empty.txt', data: Buffer.alloc(0) },
  ]));
  const dest = path.join(tmp, 'out');
  fs.mkdirSync(dest, { recursive: true });
  await extractZipSafely(zipPath, dest, { maxExtractedBytes: 1024, maxEntries: 10 });
  assert.equal(fs.lstatSync(path.join(dest, 'winfolder')).isDirectory(), true, 'F3: 须识别 Windows 0x0010 目录属性');
  assert.equal(fs.readFileSync(path.join(dest, 'empty.txt')).length, 0, 'F3: 空文件须成功解压');

  // ZIP64 哨兵值须拒绝
  const badZip = path.join(tmp, 'zip64.zip');
  const buf64 = Buffer.alloc(22);
  buf64.writeUInt32LE(0x06054b50, 0);
  buf64.writeUInt16LE(0xffff, 8); buf64.writeUInt16LE(0xffff, 10);
  buf64.writeUInt32LE(0xffffffff, 12); buf64.writeUInt32LE(0xffffffff, 16);
  fs.writeFileSync(badZip, buf64);
  await assert.rejects(() => extractZipSafely(badZip, dest, { maxExtractedBytes: 1024, maxEntries: 10 }), /ZIP64/);
});

// [F2] 真实 .tar.xz 流式解压与实时字节止损
if (process.platform === 'darwin') {
  await withTmpAsync('f2-tarxz', async (tmp) => {
    const src = path.join(tmp, 'src');
    fs.mkdirSync(path.join(src, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(src, 'bin', 'big'), Buffer.alloc(4096, 'Z'), { mode: 0o755 });
    const arch = path.join(tmp, 'big.tar.xz');
    execFileSync('/usr/bin/tar', ['-cJf', arch, '-C', src, 'bin/big']);
    const res = spawnSync(process.execPath, [
      path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'),
      '--offline', '--lock-file',
      (() => {
        const lf = path.join(tmp, 'lock.json');
        fs.writeFileSync(lf, JSON.stringify({
          version: 1,
          targets: {
            [`${(process.platform === 'darwin' || process.platform === 'win32') ? process.platform : 'darwin'}-${process.arch}`]: {
              rg: {
                version: '1.0.0', license: 'MIT', url: 'https://127.0.0.1:1/big.tar.xz',
                mirrors: [], sha256: sha256(fs.readFileSync(arch)), archiveType: 'tar.xz',
                maxBytes: 1024 * 1024, maxExtractedBytes: 1024, maxEntries: 10, requiredFiles: ['bin/big'], emulated: false,
              },
            },
          },
        }));
        return lf;
      })(),
      '--cache-dir', tmp, '--out-dir', path.join(tmp, 'out'),
    ], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, 'F2: .tar.xz 超 maxExtractedBytes 必须实时止损失败');
    assert.match(res.stdout + res.stderr, /maxExtractedBytes|字节|上限/);
  });
}

// [F5] atomicSwapDir 换入失败且回滚失败时保留独立 backupDir，不误删既有 outDir
withTmp('f5-swap', (tmp) => {
  const outDir = path.join(tmp, 'out');
  const stageDir = path.join(tmp, 'stage');
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(stageDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'keep.txt'), 'good');
  fs.writeFileSync(path.join(stageDir, 'new.txt'), 'new');
  let callCount = 0;
  let thrown = null;
  try {
    atomicSwapDir(stageDir, outDir, (s, d) => {
      callCount += 1;
      if (callCount === 1) { fs.renameSync(s, d); return; }
      const err = new Error('simulated rename failure');
      err.code = 'EXDEV';
      throw err;
    });
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown && /保留在/.test(thrown.message), 'F5: 回滚失败须抛出包含恢复路径的错误');
  const bakNames = fs.readdirSync(tmp).filter((n) => n.startsWith('out.bak-'));
  assert.equal(bakNames.length, 1, 'F5: 既有完好目录须保留在独立 backupDir 中');
  assert.equal(fs.readFileSync(path.join(tmp, bakNames[0], 'keep.txt'), 'utf8'), 'good');
});

// [F6] verifyBinaryArch 硬拒 other/unknown 与 raw 脚本
withTmp('f6-arch', (tmp) => {
  const elf = path.join(tmp, 'fake.elf');
  fs.writeFileSync(elf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
  assert.throws(() => verifyBinaryArch(elf, 'darwin', 'arm64', false, { archiveType: 'tar.gz', relPath: 'bin/rg' }), /魔数/);

  const html = path.join(tmp, 'err.html');
  fs.writeFileSync(html, '<html>error</html>');
  assert.throws(() => verifyBinaryArch(html, 'darwin', 'arm64', false, { archiveType: 'raw', relPath: 'bin/cloudflared' }), /魔数/);

  const sh = path.join(tmp, 'wrap.sh');
  fs.writeFileSync(sh, '#!/bin/sh\necho ok\n');
  assert.throws(() => verifyBinaryArch(sh, 'darwin', 'arm64', false, { archiveType: 'raw', relPath: 'bin/cloudflared' }), /魔数/);
  assert.equal(verifyBinaryArch(sh, 'darwin', 'arm64', false, { archiveType: 'tar.gz', relPath: 'bin/rg' }).kind, 'script');

  // win32-arm64 emulated PE x64 放行
  const peX64 = Buffer.alloc(128, 0);
  peX64[0] = 0x4d; peX64[1] = 0x5a;
  peX64.writeUInt32LE(0x40, 0x3c);
  peX64.write('PE\0\0', 0x40, 'ascii');
  peX64.writeUInt16LE(0x8664, 0x44);
  const pePath = path.join(tmp, 'cf.exe');
  fs.writeFileSync(pePath, peX64);
  assert.equal(verifyBinaryArch(pePath, 'win32', 'arm64', true, { archiveType: 'raw', relPath: 'bin/cloudflared.exe' }).arch, 'x64');
  assert.throws(() => verifyBinaryArch(pePath, 'win32', 'arm64', false, { archiveType: 'raw', relPath: 'bin/cloudflared.exe' }), /架构不匹配/);
});

// [M4] 别名映射（uvx->uv、bash->git）、清单无效回退态 fallback_system、大小写不敏感 fallback 与 bash 变体清理
withTmp('m4-alias-and-diag', (tmp) => {
  const anchor = path.join(tmp, 'Resources');
  const rtDir = path.join(anchor, '_up_', 'vendor', 'bundled-runtime');
  fs.mkdirSync(path.join(rtDir, 'bin'), { recursive: true });
  const uvBuf = Buffer.from('#!/bin/sh\necho uvx\n');
  fs.writeFileSync(path.join(rtDir, 'bin', 'uvx'), uvBuf, { mode: 0o755 });
  fs.writeFileSync(path.join(rtDir, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    target: `${(process.platform === 'darwin' || process.platform === 'win32') ? process.platform : 'darwin'}-${process.arch}`,
    generatedAt: '2026-12-28T00:00:00Z',
    signatureMode: 'none',
    tools: { uv: { version: '0.14.0', license: 'MIT OR Apache-2.0', emulated: false, entry: 'bin/uv' } },
    files: [{ path: 'bin/uvx', size: uvBuf.length, sha256: sha256(uvBuf), executable: true }],
  }));
  const uvxHit = resolveBundledTool('uvx', { resourcesDir: anchor, env: {} });
  assert.equal(uvxHit?.version, '0.14.0', 'M4: uvx 须通过别名映射继承 manifest.tools.uv 版本');
  assert.equal(uvxHit?.license, 'MIT OR Apache-2.0');

  // 清单损坏但后端处于回退态 -> tools.node.status === 'fallback_system'
  fs.writeFileSync(path.join(rtDir, 'manifest.json'), '{broken');
  const diagInvalidFb = getLocalToolchainDiagnostics({
    resourcesDir: anchor,
    env: { cgui_bundled_node_fallback: '1', cgui_bundled_node_fallback_reason: 'spawn_error' },
    home: tmp,
  });
  assert.equal(diagInvalidFb.status, 'invalid');
  assert.equal(diagInvalidFb.tools.node.status, 'fallback_system', 'M4: 清单无效但已回退系统 Node 时须报 fallback_system');
  assert.equal(diagInvalidFb.tools.node.reason, 'spawn_error');

  // Windows CLAUDE_CODE_GIT_BASH_PATH 与 NoDefaultCurrentDirectoryInExePath 大小写变体无条件清理
  const winEnv = {
    PATH: 'C:\\Windows\\System32',
    claude_code_git_bash_path: 'C:\\Old\\bash.exe',
    nodefaultcurrentdirectoryinexepath: '0',
  };
  applyBundledToolchainEnv(winEnv, {
    platform: 'win32',
    resourcesDir: 'C:\\NoSuchResources',
    settingsEnv: { CLAUDE_CODE_GIT_BASH_PATH: 'D:\\User\\bash.exe' },
    lstatFn: () => null,
  });
  assert.deepEqual(Object.keys(winEnv).filter((k) => k.toLowerCase() === 'claude_code_git_bash_path'), ['CLAUDE_CODE_GIT_BASH_PATH']);
  assert.equal(winEnv.CLAUDE_CODE_GIT_BASH_PATH, 'D:\\User\\bash.exe');
  assert.deepEqual(Object.keys(winEnv).filter((k) => k.toLowerCase() === 'nodefaultcurrentdirectoryinexepath'), ['NoDefaultCurrentDirectoryInExePath']);
  assert.equal(winEnv.NoDefaultCurrentDirectoryInExePath, '1');

  // settingsEnv 为空且无内置 bash 时也须无条件清掉宿主残留小写 claude_code_git_bash_path
  const winEnvClear = { PATH: 'C:\\Windows\\System32', claude_code_git_bash_path: 'C:\\Stale\\bash.exe' };
  applyBundledToolchainEnv(winEnvClear, {
    platform: 'win32',
    resourcesDir: 'C:\\NoSuchResources',
    settingsEnv: {},
    lstatFn: () => null,
  });
  assert.equal(Object.keys(winEnvClear).some((k) => k.toLowerCase() === 'claude_code_git_bash_path'), false);
});

// ── 6. R2 回归单测 ───────────────────────────────────────────────────────────
// [R2-1] extract7zSfxSafely 缺少独立分隔行 / 0 条目时立即 fail-closed，严禁执行 7z x
withTmp('r2-7z-sep', (tmp) => {
  const calls = [];
  const fakeSpawn = (_bin, args) => {
    calls.push(args[0]);
    return { status: 0, stdout: 'Path = some----------file.txt\n', stderr: '' };
  };
  assert.throws(
    () => extract7zSfxSafely(path.join(tmp, 'a.7z.exe'), tmp, { maxEntries: 10, maxExtractedBytes: 1024 }, { sevenZipPath: 'C:\\7z.exe', spawnSyncFn: fakeSpawn }),
    /分隔线/,
    'R2: 缺独立分隔行必须拒收',
  );
  assert.deepEqual(calls, ['l'], 'R2: 缺分隔线绝不得执行 7z x');

  calls.length = 0;
  const fakeEmpty = (_bin, args) => {
    calls.push(args[0]);
    return { status: 0, stdout: '----------\n\n', stderr: '' };
  };
  assert.throws(
    () => extract7zSfxSafely(path.join(tmp, 'a.7z.exe'), tmp, { maxEntries: 10, maxExtractedBytes: 1024 }, { sevenZipPath: 'C:\\7z.exe', spawnSyncFn: fakeEmpty }),
    /任何有效条目/,
    'R2: 0 条目必须拒收',
  );
  assert.deepEqual(calls, ['l'], 'R2: 0 条目绝不得执行 7z x');
});

// [R2-2] runPostSignSmokeTests 必须将 stageDir/bin 前置到 PATH 首位（bin/npm 命中 stageDir/bin/node）
if (process.platform !== 'win32') {
  withTmp('r2-smoke-path', (tmp) => {
    const stage = path.join(tmp, 'stage');
    fs.mkdirSync(path.join(stage, 'bin'), { recursive: true });
    const marker = path.join(tmp, 'hit-node.txt');
    fs.writeFileSync(path.join(stage, 'bin', 'node'), `#!/bin/sh\necho STAGE_NODE > "${marker}"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(stage, 'bin', 'npm'), '#!/usr/bin/env node\n', { mode: 0o755 });
    runPostSignSmokeTests(
      stage,
      { node: { name: 'node', requiredFiles: ['bin/node', 'bin/npm'] } },
      `${process.platform}-${process.arch}`,
    );
    assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'STAGE_NODE', 'R2: 签后烟测须优先命中 stageDir/bin/node');
  });
}

// [R2-6a] .tar.xz 正向流式解压成功用例
if (process.platform === 'darwin') {
  await withTmpAsync('r2-tarxz-ok', async (tmp) => {
    const src = path.join(tmp, 'src');
    fs.mkdirSync(path.join(src, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(src, 'licenses'), { recursive: true });
    const payload = Buffer.from('#!/bin/sh\necho rg-ok\n', 'utf8');
    fs.writeFileSync(path.join(src, 'bin', 'rg'), payload, { mode: 0o755 });
    fs.writeFileSync(path.join(src, 'licenses', 'rg-LICENSE'), 'MIT\n');
    const arch = path.join(tmp, 'rg.tar.xz');
    execFileSync('/usr/bin/tar', ['-cJf', arch, '-C', src, 'bin/rg', 'licenses/rg-LICENSE']);
    const lf = path.join(tmp, 'lock.json');
    fs.writeFileSync(lf, JSON.stringify({
      version: 1,
      targets: {
        [`${process.platform}-${process.arch}`]: {
          rg: {
            version: '1.0.0', license: 'MIT', url: 'https://127.0.0.1:1/rg.tar.xz',
            mirrors: [], sha256: sha256(fs.readFileSync(arch)), archiveType: 'tar.xz',
            maxBytes: 1024 * 1024, maxExtractedBytes: 1024 * 1024, maxEntries: 20,
            requiredFiles: ['bin/rg', 'licenses/rg-LICENSE'], emulated: false,
          },
        },
      },
    }));
    const outDir = path.join(tmp, 'out');
    const res = spawnSync(process.execPath, [
      path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'),
      '--offline', '--lock-file', lf, '--cache-dir', tmp, '--out-dir', outDir,
    ], { encoding: 'utf8' });
    assert.equal(res.status, 0, `R2: .tar.xz 正向解压应成功: ${res.stdout}\n${res.stderr}`);
    assert.deepEqual(fs.readFileSync(path.join(outDir, 'bin', 'rg')), payload);
    assert.equal(fs.existsSync(path.join(outDir, 'licenses', 'THIRD_PARTY_RUNTIME_NOTICES.md')), true);
  });
}

// [R2-6b] TAR 恰停在 512B 边界缺 EOF 块与空流均须拒收
await withTmpAsync('r2-tar-no-eof', async (tmp) => {
  await assert.rejects(
    () => extractTarBufferSafely(Readable.from([]), tmp, { maxExtractedBytes: 1024, maxEntries: 10 }),
    /EOF|截断/,
    'R2: 空 TAR 流必须拒收',
  );
  const hdr = Buffer.alloc(512, 0);
  hdr.write('bin/a', 0, 'utf8');
  hdr.write('0000755\0', 100, 'ascii');
  hdr.write('00000000000\0', 124, 'ascii');
  hdr.write('0', 156, 'ascii');
  hdr.write('ustar\0', 257, 'ascii');
  await assert.rejects(
    () => extractTarBufferSafely(Readable.from([hdr]), tmp, { maxExtractedBytes: 1024, maxEntries: 10 }),
    /EOF|截断/,
    'R2: 恰停在 512B 边界缺 EOF 块必须拒收',
  );
});

// [R2-6c] ZIP 末条越界与 compSize=0 && method=8 拒收
await withTmpAsync('r2-zip-bounds', async (tmp) => {
  // 中央目录声明 extraLen 越出 cd.length
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(1, 28); // nameLen=1
  cdh.writeUInt16LE(100, 30); // extraLen 越界
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdh.length, 12); eocd.writeUInt32LE(0, 16);
  const badCd = path.join(tmp, 'bad-cd.zip');
  fs.writeFileSync(badCd, Buffer.concat([cdh, eocd]));
  await assert.rejects(() => extractZipSafely(badCd, tmp, { maxExtractedBytes: 1024, maxEntries: 10 }), /越界/);

  // compSize=0 && method=8
  const nb = Buffer.from('a.txt', 'utf8');
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(8, 8); lfh.writeUInt16LE(nb.length, 26);
  const cd2 = Buffer.alloc(46);
  cd2.writeUInt32LE(0x02014b50, 0); cd2.writeUInt16LE(8, 10); cd2.writeUInt32LE(0, 20);
  cd2.writeUInt16LE(nb.length, 28); cd2.writeUInt32LE(0, 42);
  const eocd2 = Buffer.alloc(22);
  eocd2.writeUInt32LE(0x06054b50, 0);
  eocd2.writeUInt16LE(1, 8); eocd2.writeUInt16LE(1, 10);
  eocd2.writeUInt32LE(cd2.length + nb.length, 12); eocd2.writeUInt32LE(lfh.length + nb.length, 16);
  const badDeflate = path.join(tmp, 'bad-deflate0.zip');
  fs.writeFileSync(badDeflate, Buffer.concat([lfh, nb, cd2, nb, eocd2]));
  await assert.rejects(() => extractZipSafely(badDeflate, tmp, { maxExtractedBytes: 1024, maxEntries: 10 }), /压缩长度非法/);
});

// ── 7. R4 回归单测（isDirectCliEntry realpath/大小写 与 parseTarOctal base-256/八进制）──
if (process.platform !== 'win32') {
  withTmp('r4-direct-entry', (tmp) => {
    const realFile = path.join(tmp, 'real.mjs');
    const symFile = path.join(tmp, 'link.mjs');
    fs.writeFileSync(realFile, '// stub\n');
    fs.symlinkSync(realFile, symFile);
    assert.equal(isDirectCliEntry(symFile, `file://${realFile}`, 'darwin'), true, 'R4: 符号链入口须经 realpath 匹配');
    assert.equal(
      isDirectCliEntry('C:\\Foo\\Script.mjs', 'file:///c:/foo/script.mjs', 'win32', (p) => p),
      true,
      'R4: Windows 路径大小写差异须归一匹配',
    );
  });
}

{
  // 正数 base-256: 0x80 + 0x0100 = 256
  const posBase256 = Buffer.alloc(12, 0);
  posBase256[0] = 0x80;
  posBase256[10] = 0x01;
  posBase256[11] = 0x00;
  assert.equal(parseTarOctal(posBase256), 256, 'R4: 正数 GNU base-256 须正确解析');

  // 负数 base-256: 0xff 开头须拒收
  const negBase256 = Buffer.alloc(12, 0xff);
  assert.throws(() => parseTarOctal(negBase256), /负数/);

  // 超 Number.MAX_SAFE_INTEGER 的 base-256 须拒收
  const hugeBase256 = Buffer.alloc(12, 0);
  hugeBase256[0] = 0x80;
  hugeBase256[1] = 0x01;
  assert.throws(() => parseTarOctal(hugeBase256), /安全整数上限/);

  // 畸形八进制 "10xyz" 须拒收，合法八进制 "0000755\0" 正常解析
  assert.throws(() => parseTarOctal(Buffer.from('10xyz\0', 'ascii')), /八进制/);
  assert.equal(parseTarOctal(Buffer.from('0000755\0', 'ascii')), 0o755);
  assert.equal(parseTarOctal(Buffer.from('\0\0\0', 'ascii')), 0);
}

console.log('PASS check-r326-bundled-runtime');
