#!/usr/bin/env node
// r326 内置核心运行环境 — 白盒单元测试与自动守卫
// Run: node tests/unit/check-r326-bundled-runtime.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { inferResourcesRoot } from '../../server/utils/resources-root.js';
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
}

{
  const prepSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'prepare-bundled-runtime.mjs'), 'utf8');
  assert.equal(prepSrc.includes('--allow-empty-hashes'), false, '准备脚本禁含 --allow-empty-hashes');
  assert.equal(prepSrc.includes('Expand-Archive'), false, '准备脚本禁使用黑盒 Expand-Archive');
  assert.equal(/redirect\s*:\s*['"]follow['"]/.test(prepSrc), false, '准备脚本禁使用自动跟随重定向');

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
  fs.writeFileSync(path.join(rtDir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), npmCli, { mode: 0o755 });
  fs.symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', path.join(rtDir, 'bin', 'npm'));

  const manifest = {
    schemaVersion: 1,
    target: `${process.platform}-${process.arch}`,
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

  // 包内相对 npm 软链允许
  if (process.platform !== 'win32') {
    const npmCheck = verifyPathChainFromAnchor(anchor, ['_up_', 'vendor', 'bundled-runtime', 'bin', 'npm'], {
      allowTerminalRelativeSymlinkRoot: path.join(rtDir, 'lib', 'node_modules', 'npm'),
      expectExecutable: true,
    });
    assert.equal(npmCheck.ok, true, '包内相对软链 npm 应放行');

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

console.log('PASS check-r326-bundled-runtime');
