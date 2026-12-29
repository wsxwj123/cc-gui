#!/usr/bin/env node
// r335 白盒单测：路径规范化、强口令、Quick/Named 隧道校验、SSH 跨平台安全白名单与参数构造、
// 离线 QR V1–V12 Level M 矩阵解码回读闭环、三档公网策略与四大敏感目录隔离。
// Run: node tests/unit/check-r335-tunnel-and-ssh.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildCleanSshEnv,
  buildPosixWorkdirExpr,
  buildSshProbeArgs,
  buildSshProbeCommand,
  buildSshTerminalArgs,
  classifySshProbeError,
  extractQuickTunnelHostname,
  generateStrongPassword,
  listSafeSshKeys,
  maskIp,
  normalizeRequestPath,
  parseSshProbeStdout,
  redactTunnelSecrets,
  resolveSshBinary,
  summarizeUa,
  validateIdentityFile,
  validateNamedTunnelHostname,
  validateNamedTunnelToken,
  validateRemoteHostPayload,
  validateRemoteWorkdir,
  validateSshHost,
  validateStrongPassword,
} from '../../server/utils/tunnel-ssh-guard.js';

import {
  checkActiveSlotStandardScope,
  checkChatScopeBody,
  clampStandardPermissionMode,
  evaluateManagedTunnelPolicy,
  isAbsoluteLocalOnlyEndpoint,
  isActiveSlotAllowedUnderScope,
  isReadonlySafeUpdatedInput,
  isRemoteSensitiveHomePath,
  isStandardManagedTunnelReq,
  localOnlyAndScopeGateMiddleware,
  matchesApiPrefix,
  pathNormalizationMiddleware,
  pruneLoginFailsMap,
  resolveExitPlanApprovedMode,
  resolveStandardSafePermissionMode,
  shouldClampPlanExitToDefault,
} from '../../server/services/local-only-gate.js';

import {
  authMiddleware,
  clearActiveManagedTunnel,
  getNetworkConfigPath,
  setActiveManagedTunnel,
  setPassword,
} from '../../server/services/auth.js';

import {
  buildIsolatedCloudflaredEnv,
  emergencyStopManagedTunnel,
  getTunnelStatusSnapshot,
  saveNamedTunnelConfig,
  startManagedTunnel,
  stopManagedTunnel,
} from '../../server/services/cloudflared-tunnel.js';
import { createQueueHandlers } from '../../server/routes/chat-queue.js';
import { isProtectedLocalOnlyReq } from '../../server/routes/cli-installer.js';
import { assertSafeName } from '../../server/routes/mcp.js';
import { listRemoteHosts, resolveRemoteHostForTerminal } from '../../server/services/remote-hosts.js';

import { encodeQrMatrix, generateQrSvg, QR_MAX_BYTES } from '../../client/src/utils/qrSvg.js';

let passed = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
    })
    .catch((err) => {
      console.error(`✗ ${name}\n  ${err?.stack || err}`);
      process.exit(1);
    });
}

// ── 1. 路径规范化 ────────────────────────────────────────────────────────────
await test('路径规范化：拒绝非 / 开头、# 片段、畸形编码、控制符与反斜杠', () => {
  for (const bad of [
    '',
    'http://127.0.0.1/api/tunnel/start',
    'https://evil.com/api/tunnel/start',
    '*',
    '/api/tunnel/start#frag',
    '/api/files/%ZZbad',
    '/api/files/%00null',
    '/api/files/%0d%0ainject',
    '/api/files/a\\b',
    '/api/files/%5csecret',
  ]) {
    const r = normalizeRequestPath(bad);
    assert.equal(r.ok, false, `应拒绝: ${JSON.stringify(bad)}`);
    assert.equal(r.code, 'INVALID_REQUEST_PATH');
  }
});

await test('路径规范化：折叠多斜杠、解析 ./..、转小写、去尾斜杠与剥查询串', () => {
  assert.equal(normalizeRequestPath('//api///Tunnel//Start/?a=1').normPath, '/api/tunnel/start');
  assert.equal(normalizeRequestPath('/api/chat/../tunnel/start').normPath, '/api/tunnel/start');
  assert.equal(normalizeRequestPath('/api/files/%77rite').normPath, '/api/files/write');
  assert.equal(normalizeRequestPath('/api/./RESTART/').normPath, '/api/restart');
  assert.equal(normalizeRequestPath('/').normPath, '/');
});

// ── 2. 强口令规则与随机生成 ──────────────────────────────────────────────────
await test('强口令校验：拒绝过短/过长/控制符/单类/双字符循环/单调步进/黑名单', () => {
  for (const weak of [
    'Short1!',            // <10
    'a'.repeat(129) + '1', // >128
    'Abcd12345\n6',       // 控制符
    'abcdefghij',         // 单类 + 步进
    '0123456789',         // 单类 + 步进
    '1111111111',         // 全相同
    'a1a1a1a1a1',         // 2字符循环
    'AbCdEfGhIj',         // 忽略大小写 ASCII 步进 +1
    'JiHgFeDcBa',         // 忽略大小写 ASCII 步进 -1
    'Password123',        // 黑名单
    'qwerty12345',        // 黑名单
    'Admin12345',         // 黑名单
  ]) {
    const r = validateStrongPassword(weak);
    assert.equal(r.ok, false, `弱口令应被拒绝: ${weak}`);
    assert.equal(r.code, 'TUNNEL_WEAK_PASSWORD');
  }
});

await test('强口令校验：放行 2 类及以上合规强口令（含非 ASCII 归符号类）及随机生成', () => {
  for (const strong of [
    'Coral7Bridge',
    'my-pass-2026!',
    '你好世界2026测试口令',
    'Xk9#mP2qWz7v',
  ]) {
    assert.equal(validateStrongPassword(strong).ok, true, `强口令应放行: ${strong}`);
  }
  for (let i = 0; i < 20; i += 1) {
    const g = generateStrongPassword(12);
    assert.equal(g.length, 12);
    assert.equal(validateStrongPassword(g).ok, true);
  }
});

// ── 3. Quick / Named 隧道校验与脱敏 ──────────────────────────────────────────
await test('Quick / Named 域名与 Token 校验及脱敏', () => {
  assert.equal(
    extractQuickTunnelHostname('INF |  https://demo-node-123.trycloudflare.com  |'),
    'demo-node-123.trycloudflare.com',
  );
  assert.equal(extractQuickTunnelHostname('https://evil.com/trycloudflare.com'), null);
  assert.equal(extractQuickTunnelHostname('https://-bad.trycloudflare.com'), null);

  assert.equal(validateNamedTunnelHostname('chat.example.com').hostname, 'chat.example.com');
  assert.equal(validateNamedTunnelHostname('Chat.Example.COM').hostname, 'chat.example.com');
  for (const badHost of [
    'https://chat.example.com',
    'chat.example.com:443',
    'chat.example.com/a',
    '*.example.com',
    '127.0.0.1',
    '1.2.3.4',
    'localhost',
    'a.localhost',
    'chat.example.com.',
    'singlelabel',
    ' bad.example.com',
  ]) {
    assert.equal(validateNamedTunnelHostname(badHost).ok, false, `非法命名域名应拒: ${badHost}`);
  }

  const goodTok = 'eyJhIjoiMSIsImIiOiIyIn0_valid-Token+123456==';
  assert.equal(validateNamedTunnelToken(goodTok).ok, true);
  assert.equal(validateNamedTunnelToken('short').ok, false);
  assert.equal(validateNamedTunnelToken('bad token with spaces 1234567890123456').ok, false);

  const redacted = redactTunnelSecrets(`--token ${goodTok} TUNNEL_TOKEN=${goodTok}`, [goodTok]);
  assert.equal(redacted.includes(goodTok), false);
  assert.equal(maskIp('::ffff:203.0.113.42'), '203.0.*.*');
  assert.equal(summarizeUa('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1'), 'iOS Safari');
});

// ── 4. SSH 输入校验与跨平台 identityFile 安全白名单 ──────────────────────────
await test('SSH 主机、用户名、明文凭据拦截与 remoteWorkdir 正向白名单', () => {
  assert.equal(validateSshHost('10.0.1.25').ok, true);
  assert.equal(validateSshHost('dev-01.example.com').ok, true);
  assert.equal(validateSshHost('2001:db8::1').ok, true, '合法裸 IPv6 应放行');
  for (const bad of ['-oProxyCommand=id', '[::1]', 'fe80::1%en0', 'host name', 'a;id', 'bad..com']) {
    assert.equal(validateSshHost(bad).ok, false, `非法 host 应拒: ${bad}`);
  }

  for (const credKey of ['password', 'passphrase', 'privateKey', 'privateKeyContent', 'secret']) {
    const r = validateRemoteHostPayload({
      alias: 'dev',
      host: '10.0.0.1',
      username: 'dev',
      authMode: 'agent',
      [credKey]: 'nope',
    });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'SSH_PASSWORD_NOT_ALLOWED');
  }

  const unknownRes = validateRemoteHostPayload({
    alias: 'dev',
    host: '10.0.0.1',
    username: 'dev',
    authMode: 'agent',
    extraArgs: ['-oProxyCommand=id'],
  });
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.code, 'SSH_INVALID_INPUT');

  assert.equal(validateRemoteWorkdir('~').workdir, '~');
  assert.equal(validateRemoteWorkdir('~/workspace/my app').workdir, '~/workspace/my app');
  assert.equal(validateRemoteWorkdir('/srv/app-1').workdir, '/srv/app-1');
  assert.equal(buildPosixWorkdirExpr('~'), '"$HOME"');
  assert.equal(buildPosixWorkdirExpr('~/workspace/app'), '"$HOME/"\'workspace/app\'');
  assert.equal(buildPosixWorkdirExpr('/srv/app'), "'/srv/app'");

  for (const badDir of [
    '~root',
    '~/../etc',
    '/srv/./app',
    '~/a;id',
    '~/$(id)',
    '~/`whoami`',
    '~/%PATH%',
    '~/a^b',
    '~/a!b',
    '~/a\\b',
    '~/a(b)',
    '~/a\nid',
    'relative/path',
  ]) {
    const r = validateRemoteWorkdir(badDir);
    assert.equal(r.ok, false, `非法 remoteWorkdir 应拒: ${badDir}`);
    assert.equal(r.code, 'SSH_UNSAFE_WORKDIR');
  }
});

await test('SSH identityFile 严格两级 lstat 白名单、枚举排除与 Windows 8.3/ADS/保留名拦截', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r335-unit-ssh-'));
  try {
    const sshDir = path.join(tmpHome, '.ssh');
    fs.mkdirSync(sshDir, { mode: 0o700 });
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), 'PRIVATE-KEY-STUB\n', { mode: 0o600 });
    fs.writeFileSync(path.join(sshDir, 'id_ed25519.pub'), 'ssh-ed25519 AAA...\n', { mode: 0o644 });
    fs.writeFileSync(path.join(sshDir, 'known_hosts'), 'host key\n', { mode: 0o644 });
    fs.writeFileSync(path.join(sshDir, 'config'), 'Host *\n', { mode: 0o600 });
    fs.writeFileSync(path.join(sshDir, 'environment'), 'A=1\n', { mode: 0o600 });
    fs.writeFileSync(path.join(sshDir, 'rc'), 'echo hi\n', { mode: 0o600 });
    fs.writeFileSync(path.join(sshDir, 'empty_key'), '', { mode: 0o600 });
    fs.writeFileSync(path.join(sshDir, 'huge_key'), Buffer.alloc(65 * 1024, 65), { mode: 0o600 });
    fs.mkdirSync(path.join(sshDir, 'subdir'));
    fs.writeFileSync(path.join(sshDir, 'subdir', 'nested_key'), 'KEY\n', { mode: 0o600 });
    fs.writeFileSync(path.join(tmpHome, 'outside_key'), 'KEY\n', { mode: 0o600 });
    let fileSymlinkCreated = false;
    try {
      fs.symlinkSync(path.join(tmpHome, 'outside_key'), path.join(sshDir, 'sym_key'));
      fileSymlinkCreated = true;
    } catch (err) {
      if (process.platform !== 'win32' || (err?.code !== 'EPERM' && err?.code !== 'EACCES')) throw err;
    }

    const okRes = validateIdentityFile('~/.ssh/id_ed25519', { home: tmpHome });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.identityFile, '~/.ssh/id_ed25519');
    assert.equal(okRes.permWarning, false);

    const listed = listSafeSshKeys({ home: tmpHome });
    assert.deepEqual(listed.map((k) => k.name), ['id_ed25519']);

    for (const bad of [
      '~/.ssh/id_ed25519.pub',
      '~/.ssh/known_hosts',
      '~/.ssh/config',
      '~/.ssh/environment',
      '~/.ssh/rc',
      '~/.ssh/empty_key',
      '~/.ssh/huge_key',
      '~/.ssh/subdir',
      '~/.ssh/subdir/nested_key',
      ...(fileSymlinkCreated ? ['~/.ssh/sym_key'] : []),
      path.join(tmpHome, 'outside_key'),
      '~/.ssh/../outside_key',
      '~/.ssh/id_ed25519:ads',
      '~/.ssh/CON',
      '~/.ssh/nul.txt',
      '~/.ssh/id_ed25519.',
      '~/.ssh/id_ed25519 ',
      '\\\\server\\share\\id_ed25519',
      '\\\\?\\C:\\Users\\a\\.ssh\\id_ed25519',
    ]) {
      const r = validateIdentityFile(bad, { home: tmpHome });
      assert.equal(r.ok, false, `非法 identityFile 应拒: ${bad}`);
      assert.equal(r.code, 'SSH_UNSAFE_IDENTITY_PATH');
    }

    // 模拟 Windows 8.3 短名展开命中黑名单（KNOWN_~1 -> known_hosts）
    const fakeStat = (isDir, size = 128) => ({
      isSymbolicLink: () => false,
      isDirectory: () => isDir,
      isFile: () => !isDir,
      size,
      mode: 0o600,
    });
    const winShortRes = validateIdentityFile('~/.ssh/KNOWN_~1', {
      home: 'C:\\Users\\dev',
      platform: 'win32',
      lstatSync: (p) => (p.toLowerCase().endsWith('\\.ssh') ? fakeStat(true) : fakeStat(false)),
      realpathSync: Object.assign(
        (p) => (p.toUpperCase().includes('KNOWN_~1') ? '\\\\?\\C:\\Users\\dev\\.ssh\\known_hosts' : p),
        { native: (p) => (p.toUpperCase().includes('KNOWN_~1') ? '\\\\?\\C:\\Users\\dev\\.ssh\\known_hosts' : p) },
      ),
    });
    assert.equal(winShortRes.ok, false);
    assert.equal(winShortRes.code, 'SSH_UNSAFE_IDENTITY_PATH');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ── 5. SSH 参数数组、正向白名单 env、Windows 优先序与错误分类 ───────────────
await test('SSH 参数数组、正向白名单 env 与错误码精确分类', () => {
  const hostCfg = {
    host: '2001:db8::1',
    port: 2222,
    username: 'dev',
    authMode: 'key',
    hostKeyPolicy: 'accept-new',
    remoteWorkdir: '~/workspace/app',
  };
  const probeArgs = buildSshProbeArgs(hostCfg, { resolvedIdentityFile: '/Users/x/.ssh/id_ed25519' });
  assert.equal(probeArgs[0], '-F');
  assert.equal(probeArgs[1], 'none');
  assert.ok(probeArgs.includes('-T'));
  assert.ok(probeArgs.includes('BatchMode=yes'));
  assert.ok(probeArgs.includes('IdentitiesOnly=yes'));
  assert.ok(probeArgs.includes('IdentityAgent=none'));
  assert.ok(probeArgs.includes('StrictHostKeyChecking=accept-new'));
  const ddIdx = probeArgs.indexOf('--');
  assert.equal(probeArgs[ddIdx - 2], '-l');
  assert.equal(probeArgs[ddIdx - 1], 'dev');
  assert.equal(probeArgs[ddIdx + 1], '2001:db8::1');

  const termArgs = buildSshTerminalArgs(hostCfg, {
    resolvedIdentityFile: '/Users/x/.ssh/id_ed25519',
    enterWorkdir: true,
    remoteIsNonPosix: false,
  });
  assert.ok(termArgs.includes('-t'));
  assert.ok(termArgs[termArgs.length - 1].includes('exec "${SHELL:-/bin/sh}" -l'));

  const envKey = buildCleanSshEnv(
    { PATH: '/usr/bin', HOME: '/Users/x', SSH_AUTH_SOCK: '/tmp/agent.sock', ANTHROPIC_API_KEY: 'sk-secret' },
    { authMode: 'key', platform: 'darwin' },
  );
  assert.equal(envKey.SSH_AUTH_SOCK, undefined, 'key 模式绝不注入 SSH_AUTH_SOCK');
  assert.equal(envKey.ANTHROPIC_API_KEY, undefined, '绝不透传无关敏感环境变量');

  const envAgent = buildCleanSshEnv(
    { PATH: '/usr/bin', HOME: '/Users/x', SSH_AUTH_SOCK: '/tmp/agent.sock', SECRET: 'x' },
    { authMode: 'agent', platform: 'darwin' },
  );
  assert.equal(envAgent.SSH_AUTH_SOCK, '/tmp/agent.sock');
  assert.equal(envAgent.SECRET, undefined);

  // Windows 系统 OpenSSH 严格优先于 bundled-git
  const winBin = resolveSshBinary({
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows', PATH: 'C:\\Program Files\\Git\\usr\\bin' },
    statSync: (p) => (p === 'C:\\Windows\\System32\\OpenSSH\\ssh.exe' ? { isFile: () => true } : (() => { throw new Error('ENOENT'); })()),
  });
  assert.equal(winBin.source, 'system');
  assert.equal(winBin.agentSupported, true);

  assert.equal(classifySshProbeError('WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!').errorCode, 'SSH_HOST_KEY_CHANGED');
  assert.equal(classifySshProbeError('Host key verification failed.').errorCode, 'SSH_HOST_KEY_UNTRUSTED');
  assert.equal(classifySshProbeError('command-line line 0: Bad yes/no argument: accept-new', { hostKeyPolicy: 'accept-new' }).errorCode, 'SSH_UNSUPPORTED_HOST_KEY_POLICY');
  assert.equal(classifySshProbeError('WARNING: UNPROTECTED PRIVATE KEY FILE!').errorCode, 'SSH_KEY_PERMISSIONS');
  assert.equal(classifySshProbeError('Permission denied (publickey).').errorCode, 'SSH_AUTH_FAILED');
  assert.equal(classifySshProbeError('Connection refused').errorCode, 'SSH_UNREACHABLE');
  assert.equal(classifySshProbeError('', { timedOut: true }).errorCode, 'SSH_TIMEOUT');

  const parsed = parseSshProbeStdout('__CGUI_SSH_OK__\n__CGUI_OS__Linux\n__CGUI_CLAUDE_OK__\n__CGUI_CLAUDE_VER__2.1.358 (Claude Code)\n__CGUI_DIR_OK__\n', { configuredWorkdir: '~/app' });
  assert.equal(parsed.anchored, true);
  assert.equal(parsed.os, 'Linux');
  assert.equal(parsed.claude.installed, true);
  assert.equal(parsed.claude.version, '2.1.358');
  assert.equal(parsed.workdir.status, 'ok');
});

// ── 6. 离线 QR Code Model 2 (V1–V12 Level M) 独立解码回读闭环 ────────────────
function decodeQrMatrixForTest(modules) {
  const size = modules.length;
  const version = (size - 17) / 4;
  assert.ok(Number.isInteger(version) && version >= 1 && version <= 12);

  // 读两份 Format Info 并验证完全一致 & Level M (00)
  let fmt1 = 0;
  for (let i = 0; i <= 5; i += 1) fmt1 |= (modules[i][8] & 1) << i;
  fmt1 |= (modules[7][8] & 1) << 6;
  fmt1 |= (modules[8][8] & 1) << 7;
  fmt1 |= (modules[8][7] & 1) << 8;
  for (let i = 9; i < 15; i += 1) fmt1 |= (modules[8][14 - i] & 1) << i;

  let fmt2 = 0;
  for (let i = 0; i < 8; i += 1) fmt2 |= (modules[8][size - 1 - i] & 1) << i;
  for (let i = 8; i < 15; i += 1) fmt2 |= (modules[size - 15 + i][8] & 1) << i;

  assert.equal(fmt1, fmt2, '两份 Format Info 必须逐位一致');
  const unmaskedFmt = fmt1 ^ 0x5412;
  const ecLevel = (unmaskedFmt >>> 13) & 0x3;
  const mask = (unmaskedFmt >>> 10) & 0x7;
  assert.equal(ecLevel, 0b00, 'Level M 指示位必须为 00');

  // 验证 V7..V12 双份 Version Info
  if (version >= 7) {
    let v1 = 0;
    let v2 = 0;
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      v1 |= (modules[b][a] & 1) << i;
      v2 |= (modules[a][b] & 1) << i;
    }
    assert.equal(v1, v2, '两份 Version Info 必须一致');
    assert.equal(v1 >>> 12, version, 'Version Info 高 6 位必须等于版本号');
  }

  // 构造功能区掩码，按蛇形路径读回码字并去掩码
  const ALIGN = [
    null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58],
  ][version];
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
  const markRect = (r0, c0, r1, c1) => {
    for (let r = Math.max(0, r0); r <= Math.min(size - 1, r1); r += 1) {
      for (let c = Math.max(0, c0); c <= Math.min(size - 1, c1); c += 1) isFunc[r][c] = 1;
    }
  };
  for (let i = 0; i < size; i += 1) { isFunc[6][i] = 1; isFunc[i][6] = 1; }
  markRect(0, 0, 8, 8);
  markRect(0, size - 8, 8, size - 1);
  markRect(size - 8, 0, size - 1, 8);
  for (let i = 0; i < ALIGN.length; i += 1) {
    for (let j = 0; j < ALIGN.length; j += 1) {
      const corner = (i === 0 && j === 0) || (i === 0 && j === ALIGN.length - 1) || (i === ALIGN.length - 1 && j === 0);
      if (!corner) markRect(ALIGN[i] - 2, ALIGN[j] - 2, ALIGN[i] + 2, ALIGN[j] + 2);
    }
  }
  if (version >= 7) {
    markRect(0, size - 11, 5, size - 9);
    markRect(size - 11, 0, size - 9, 5);
  }

  const maskFn = (r, c) => {
    switch (mask) {
      case 0: return ((r + c) & 1) === 0;
      case 1: return (r & 1) === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return ((Math.floor(r / 2) + Math.floor(c / 3)) & 1) === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0;
      case 7: return ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0;
      default: return false;
    }
  };

  const bits = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert += 1) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        const rawBit = modules[r][c] & 1;
        bits.push(maskFn(r, c) ? (rawBit ^ 1) : rawBit);
      }
    }
  }

  const GROUPS = [
    null,
    { ec: 10, g: [[1, 16]] },
    { ec: 16, g: [[1, 28]] },
    { ec: 26, g: [[1, 44]] },
    { ec: 18, g: [[2, 32]] },
    { ec: 24, g: [[2, 43]] },
    { ec: 16, g: [[4, 27]] },
    { ec: 18, g: [[4, 31]] },
    { ec: 22, g: [[2, 38], [2, 39]] },
    { ec: 22, g: [[3, 36], [2, 37]] },
    { ec: 26, g: [[4, 43], [1, 44]] },
    { ec: 30, g: [[1, 50], [4, 51]] },
    { ec: 22, g: [[6, 36], [2, 37]] },
  ][version];

  const totalCw = GROUPS.g.reduce((s, [c, d]) => s + c * (d + GROUPS.ec), 0);
  const codewords = new Uint8Array(totalCw);
  for (let i = 0; i < totalCw; i += 1) {
    let b = 0;
    for (let k = 0; k < 8; k += 1) b = (b << 1) | bits[i * 8 + k];
    codewords[i] = b;
  }

  // 解交织并校验每个 RS 块的伴随式全部为 0
  const blocks = [];
  for (const [cnt, dc] of GROUPS.g) {
    for (let i = 0; i < cnt; i += 1) blocks.push({ data: new Uint8Array(dc), ec: new Uint8Array(GROUPS.ec) });
  }
  const maxDc = Math.max(...blocks.map((b) => b.data.length));
  let pos = 0;
  for (let i = 0; i < maxDc; i += 1) {
    for (const blk of blocks) {
      if (i < blk.data.length) blk.data[i] = codewords[pos++];
    }
  }
  for (let i = 0; i < GROUPS.ec; i += 1) {
    for (const blk of blocks) blk.ec[i] = codewords[pos++];
  }

  // GF(256) 伴随式校验：S_k = poly(alpha^k) === 0 (k = 0..ec-1)
  const gfExp = new Uint8Array(512);
  const gfLog = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    gfExp[i] = x; gfLog[x] = i;
    x <<= 1; if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) gfExp[i] = gfExp[i - 255];
  const gfMul = (a, b) => (a && b ? gfExp[gfLog[a] + gfLog[b]] : 0);

  for (const blk of blocks) {
    const full = new Uint8Array(blk.data.length + blk.ec.length);
    full.set(blk.data, 0);
    full.set(blk.ec, blk.data.length);
    for (let k = 0; k < GROUPS.ec; k += 1) {
      let syn = 0;
      const root = gfExp[k];
      for (let i = 0; i < full.length; i += 1) syn = gfMul(syn, root) ^ full[i];
      assert.equal(syn, 0, `V${version} RS 伴随式 k=${k} 必须为 0`);
    }
  }

  const streamBits = [];
  for (const blk of blocks) {
    for (const byte of blk.data) {
      for (let b = 7; b >= 0; b -= 1) streamBits.push((byte >>> b) & 1);
    }
  }
  let ptr = 0;
  const readBits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i += 1) v = (v << 1) | streamBits[ptr++];
    return v;
  };
  assert.equal(readBits(4), 0b0100, 'Byte Mode 标志必须为 0100');
  const lenBits = version >= 10 ? 16 : 8;
  const byteLen = readBits(lenBits);
  const decodedBytes = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i += 1) decodedBytes[i] = readBits(8);
  return new TextDecoder().decode(decodedBytes);
}

await test('离线 QR V1–V12 Level M 覆盖短域名/长域名(250+字符)/287上限与 288 安全降级', () => {
  const vectors = [
    'https://a.io/',                                                              // V1
    'https://quick-demo-2026.trycloudflare.com/',                                 // V3
    `https://${'sub-domain-label-12345.'.repeat(5)}example.com/`,                 // V7
    `https://${'very-long-subdomain-segment-0123456789.'.repeat(6)}example.org/`, // V10–V12 (>240 chars)
    `https://${'a'.repeat(274)}.com/`,                                            // 287 bytes exact max (V12)
  ];
  for (const url of vectors) {
    const res = generateQrSvg(url);
    assert.equal(res.ok, true, `应成功编码 (${url.length} chars)`);
    assert.ok(res.svg.startsWith('<svg ') && res.svg.includes('<path d="'));
    assert.equal(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/.test(res.svg), false, 'SVG 中除 w3.org 命名空间外不得包含任何外部 URL');
    const roundtrip = decodeQrMatrixForTest(res.modules);
    assert.equal(roundtrip, url, `QR 解码回读必须逐字节一致 (V${res.version})`);
  }
  const over = encodeQrMatrix('a'.repeat(QR_MAX_BYTES + 1));
  assert.equal(over.ok, false);
  assert.equal(over.reason, 'overflow');
});

// ── 7. 三档公网策略、绝对 LOCAL_ONLY 清单与敏感目录 ──────────────────────────
await test('绝对 LOCAL_ONLY 清单与三档动态托管策略（lan-parity / standard / readonly-approve）', () => {
  for (const [m, p] of [
    ['GET', '/api/tunnel/status'],
    ['POST', '/api/tunnel/start'],
    ['GET', '/api/remote-hosts'],
    ['POST', '/api/network/password'],
    ['POST', '/api/restart'],
    ['POST', '/api/computer-use/enable'],
    ['POST', '/api/permissions/request'],
    ['POST', '/api/file/open'],
    ['POST', '/api/files/open'],
    ['POST', '/api/files/reveal'],
    ['POST', '/api/reveal-path'],
    ['POST', '/api/settings/reveal'],
    ['POST', '/api/image/reveal'],
    ['POST', '/api/worktree/reveal'],
    ['POST', '/api/system/open-fda-settings'],
    ['POST', '/api/sessions/sid-1/backups/bk-1/reveal'],
    ['GET', '/api/diagnostics/local'],
    ['POST', '/api/diagnostics/doctor'],
  ]) {
    assert.equal(isAbsoluteLocalOnlyEndpoint(m, p), true, `应属绝对 LOCAL_ONLY: ${m} ${p}`);
  }
  assert.equal(evaluateManagedTunnelPolicy('standard', 'POST', '/api/processes/999/kill').code, 'LOCAL_ONLY');
  assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'POST', '/api/processes/999/kill').code, 'LOCAL_ONLY');

  // lan-parity 允许普通业务读写
  assert.equal(evaluateManagedTunnelPolicy('lan-parity', 'PUT', '/api/files/write').allowed, true);
  assert.equal(evaluateManagedTunnelPolicy('lan-parity', 'POST', '/api/chat').allowed, true);

  // standard 严格 Fail-Closed 白名单：放行常规对话/中止/排队/单次审批/上传/会话重命名与置顶及只读查询
  for (const [m, p] of [
    ['GET', '/api/files/read'],
    ['GET', '/api/sessions'],
    ['POST', '/api/login'],
    ['POST', '/api/logout'],
    ['POST', '/api/chat'],
    ['POST', '/api/chat/steer'],
    ['POST', '/api/chat/queue'],
    ['POST', '/api/chat/queue/withdraw'],
    ['POST', '/api/chat/queue/promote'],
    ['POST', '/api/chat/queue/status'],
    ['POST', '/api/chat/p-123/stop'],
    ['POST', '/api/chat/p-123/stop-task'],
    ['POST', '/api/chat/p-123/stop-workflow-agent'],
    ['POST', '/api/permissions/respond/req-1'],
    ['POST', '/api/upload'],
    ['POST', '/api/upload/check'],
    ['POST', '/api/sessions/s1/attachments'],
    ['PUT', '/api/prefs/custom-titles'],
    ['PUT', '/api/prefs/pinned'],
  ]) {
    assert.equal(evaluateManagedTunnelPolicy('standard', m, p).allowed, true, `standard 应放行: ${m} ${p}`);
  }

  // standard 严格 Fail-Closed：全部高危写入口与未登记未来写端点一律拦截 403 TUNNEL_SCOPE_RESTRICTED
  for (const [m, p] of [
    ['POST', '/api/chat/permission-mode'],
    ['PUT', '/api/files/write'],
    ['POST', '/api/files/delete'],
    ['POST', '/api/artifacts/export'],
    ['PUT', '/api/settings'],
    ['PUT', '/api/settings-env'],
    ['PUT', '/api/global-hooks'],
    ['PUT', '/api/project-hooks'],
    ['POST', '/api/plugins/install'],
    ['PUT', '/api/plugins/demo/enable'],
    ['POST', '/api/custom-providers'],
    ['PUT', '/api/custom-providers/p1'],
    ['POST', '/api/provider/switch'],
    ['PUT', '/api/auto-audit/model'],
    ['PUT', '/api/prompt-cache'],
    ['PUT', '/api/model'],
    ['POST', '/api/workspace-trust'],
    ['POST', '/api/file/revert'],
    ['POST', '/api/sessions/s1/rewind-files'],
    ['POST', '/api/sessions/s1/restore-file'],
    ['DELETE', '/api/native-file-backups/s1'],
    ['PUT', '/api/memory'],
    ['POST', '/api/workflow-run/resume'],
    ['POST', '/api/bgtask/kill'],
    ['PUT', '/api/prefs/third-party-auto'],
    ['PUT', '/api/prefs/hotkey'],
    ['PUT', '/api/prefs/close-behavior'],
    ['PUT', '/api/prefs/display-name'],
    ['POST', '/api/xsession/messages'],
    ['PUT', '/api/xsession/config'],
    ['DELETE', '/api/sessions/s1'],
    ['POST', '/api/project/purge'],
    ['POST', '/api/unknown-future-write'],
  ]) {
    const v = evaluateManagedTunnelPolicy('standard', m, p);
    assert.equal(v.allowed, false, `standard 必须拦截高危写入口: ${m} ${p}`);
    assert.equal(v.code, 'TUNNEL_SCOPE_RESTRICTED', `错误码应为 TUNNEL_SCOPE_RESTRICTED: ${m} ${p}`);
  }

  // readonly-approve Fail-Closed 仅放白名单只读与单次审批，且禁止借 updatedInput 篡改工具入参
  assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'GET', '/api/sessions').allowed, true);
  assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'GET', '/api/files/read').allowed, true);
  assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'POST', '/api/permissions/respond/abc').allowed, true);
  assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'POST', '/api/chat').allowed, false);
  assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'PUT', '/api/files/write').allowed, false);
  assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'POST', '/api/unknown-future-endpoint').allowed, false);

  assert.equal(isReadonlySafeUpdatedInput(undefined), true);
  assert.equal(isReadonlySafeUpdatedInput(null), true);
  assert.equal(isReadonlySafeUpdatedInput({ questions: [], answers: { q1: 'yes' } }), true);
  assert.equal(isReadonlySafeUpdatedInput({ answers: { a: '1' }, annotations: {} }), true);
  assert.equal(isReadonlySafeUpdatedInput({ command: 'rm -rf /' }), false);
  assert.equal(isReadonlySafeUpdatedInput({ file_path: '/etc/passwd', content: 'x' }), false);
  assert.equal(isReadonlySafeUpdatedInput({ questions: [], command: 'id' }), false);
  assert.equal(isReadonlySafeUpdatedInput(['bad']), false);
});

await test('R2 加固：validateSshHost 拒首尾空白、带空格探测脚本真 /bin/sh 语法与目录判定、remote-hosts.json 二阶注入与 cloudflared 正向白名单环境', () => {
  // 1) validateSshHost 拒绝首尾空白
  assert.equal(validateSshHost(' 10.0.0.1').ok, false);
  assert.equal(validateSshHost('10.0.0.1 ').ok, false);
  assert.equal(validateSshHost(' dev.example.com ').ok, false);

  // 2) buildSshProbeArgs / buildSshTerminalArgs 防御性拒绝恶意字段
  assert.throws(() => buildSshProbeArgs({ host: '10.0.0.1; id', username: 'dev', port: 22, authMode: 'agent' }));
  assert.throws(() => buildSshProbeArgs({ host: '10.0.0.1', username: '-oProxyCommand=id', port: 22, authMode: 'agent' }));
  assert.throws(() => buildSshProbeArgs({ host: '10.0.0.1', username: 'dev', port: 22, authMode: 'agent', remoteWorkdir: '~/app; id' }));
  assert.throws(() => buildSshTerminalArgs({ host: '10.0.0.1', username: 'dev', port: 22, authMode: 'agent', remoteWorkdir: '/tmp/$(id)' }, { enterWorkdir: true }));

  // 3) 带空格路径（~/my project 与绝对路径 /.../my app）通过真实 /bin/sh -c 执行验证零嵌套单引号断裂
  if (process.platform !== 'win32') {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r335-probe-sh-'));
    try {
      const homeSpaceDir = path.join(tmpBase, 'my project');
      const absSpaceDir = path.join(tmpBase, 'srv', 'my app');
      fs.mkdirSync(homeSpaceDir, { recursive: true });
      fs.mkdirSync(absSpaceDir, { recursive: true });

      const runProbeSh = (wd) => execFileSync('/bin/sh', ['-c', buildSshProbeCommand(wd)], {
        env: { HOME: tmpBase, PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
      });

      const outHome = runProbeSh('~/my project');
      assert.ok(outHome.includes('__CGUI_SSH_OK__') && outHome.includes('__CGUI_DIR_OK__'), `~/my project 探测应命中目录: ${outHome}`);

      const outAbs = runProbeSh(absSpaceDir);
      assert.ok(outAbs.includes('__CGUI_SSH_OK__') && outAbs.includes('__CGUI_DIR_OK__'), `绝对空格路径探测应命中目录: ${outAbs}`);

      const outMiss = runProbeSh('~/missing dir');
      assert.ok(outMiss.includes('__CGUI_SSH_OK__') && outMiss.includes('__CGUI_DIR_MISSING__'), `不存在空格路径应报 MISSING: ${outMiss}`);

      const outNone = runProbeSh(null);
      assert.ok(outNone.includes('__CGUI_SSH_OK__') && outNone.includes('__CGUI_DIR_NONE__'), `未配置目录应报 NONE: ${outNone}`);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  }

  // 4) 篡改 remote-hosts.json（含 "; id" 二阶注入 / 未知字段 / 非法端口）一律触发 409 SSH_CONFIG_CORRUPTED
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  const tmpHostHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r335-hosts-corrupt-'));
  try {
    process.env.HOME = tmpHostHome;
    process.env.USERPROFILE = tmpHostHome;
    const cfgDir = path.join(tmpHostHome, '.claude-gui');
    const cfgPath = path.join(cfgDir, 'remote-hosts.json');
    fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });

    const baseValid = {
      id: 'ssh-abc12345',
      alias: 'DevBox',
      host: '10.0.0.9',
      port: 22,
      username: 'dev',
      authMode: 'agent',
      identityFile: null,
      remoteWorkdir: '~/workspace',
      hostKeyPolicy: 'accept-new',
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    };

    const tamperedCases = [
      { ...baseValid, remoteWorkdir: '~/app; id' },
      { ...baseValid, host: '10.0.0.9; id' },
      { ...baseValid, username: 'dev; id' },
      { ...baseValid, port: 70000 },
      { ...baseValid, password: 'leaked' },
      { ...baseValid, hostKeyPolicy: 'no' },
    ];
    for (const bad of tamperedCases) {
      const raw = JSON.stringify({ version: 1, hosts: [bad] });
      fs.writeFileSync(cfgPath, raw, { mode: 0o600 });
      const res = listRemoteHosts();
      assert.equal(res.ok, false, `篡改配置应被拒: ${raw}`);
      assert.equal(res.status, 409);
      assert.equal(res.code, 'SSH_CONFIG_CORRUPTED');
      assert.equal(fs.readFileSync(cfgPath, 'utf8'), raw, '损坏检测不得静默覆盖原文件');

      const termRes = resolveRemoteHostForTerminal('ssh-abc12345');
      assert.equal(termRes.ok, false);
    }
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
    fs.rmSync(tmpHostHome, { recursive: true, force: true });
  }

  // 5) buildIsolatedCloudflaredEnv 严格正向白名单（隔绝 AWS_* / GITHUB_TOKEN / 宿主 TUNNEL_TOKEN 等）
  const cleanCfEnv = buildIsolatedCloudflaredEnv('/tmp/iso-cf-home', {
    platform: 'darwin',
    baseEnv: {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/real',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      HTTPS_PROXY: 'http://127.0.0.1:7897',
      AWS_SECRET_ACCESS_KEY: 'super-secret',
      GITHUB_TOKEN: 'ghp_secret',
      OPENAI_API_KEY: 'sk-secret',
      TUNNEL_TOKEN: 'host-leaked-token',
      CLOUDFLARED_ORIGIN_CERT: '/Users/real/.cloudflared/cert.pem',
    },
  });
  assert.equal(cleanCfEnv.HOME, '/tmp/iso-cf-home');
  assert.equal(cleanCfEnv.PATH, '/usr/bin:/bin');
  assert.equal(cleanCfEnv.HTTPS_PROXY, 'http://127.0.0.1:7897');
  assert.equal(cleanCfEnv.LC_ALL, 'en_US.UTF-8');
  assert.equal('AWS_SECRET_ACCESS_KEY' in cleanCfEnv, false);
  assert.equal('GITHUB_TOKEN' in cleanCfEnv, false);
  assert.equal('OPENAI_API_KEY' in cleanCfEnv, false);
  assert.equal('TUNNEL_TOKEN' in cleanCfEnv, false);
  assert.equal('CLOUDFLARED_ORIGIN_CERT' in cleanCfEnv, false);

  const namedCfEnv = buildIsolatedCloudflaredEnv('/tmp/iso-cf-home', {
    platform: 'darwin',
    namedToken: 'named-token-only',
    baseEnv: { PATH: '/usr/bin', AWS_ACCESS_KEY_ID: 'nope' },
  });
  assert.equal(namedCfEnv.TUNNEL_TOKEN, 'named-token-only');
  assert.equal('AWS_ACCESS_KEY_ID' in namedCfEnv, false);

  // 6) R3: Windows 混合大小写 UserProfile / POSIX HOME 绝不产生双键残留
  const winCfEnv = buildIsolatedCloudflaredEnv('C:\\Users\\iso\\.claude-gui\\cf', {
    platform: 'win32',
    baseEnv: {
      Path: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      UserProfile: 'C:\\Users\\real-host',
      USERPROFILE: 'C:\\Users\\real-host-upper',
      AWS_SECRET_ACCESS_KEY: 'nope',
    },
  });
  const upKeys = Object.keys(winCfEnv).filter((k) => k.toLowerCase() === 'userprofile');
  assert.deepEqual(upKeys, ['USERPROFILE'], 'Windows 隔离环境只能有唯一 USERPROFILE 键，不得残留混合大小写 UserProfile');
  assert.equal(winCfEnv.USERPROFILE, 'C:\\Users\\iso\\.claude-gui\\cf');
  assert.equal(winCfEnv.HOME, 'C:\\Users\\iso\\.claude-gui\\cf');
  assert.equal('AWS_SECRET_ACCESS_KEY' in winCfEnv, false);
});

await test('R3 收口：subagents/followup 在 standard 档阻断提权与历史降级收紧 + _pruneLoginFails 优先保活跃锁定条目', () => {
  // 1) 静态锚点验证 chat.js 中 POST /subagents/followup 入口调用 checkChatScopeBody 并经 clampStandardPermissionMode 收紧
  const chatSrc = fs.readFileSync(new URL('../../server/routes/chat.js', import.meta.url), 'utf8');
  const followupIdx = chatSrc.indexOf("router.post('/subagents/followup'");
  assert.ok(followupIdx > 0, '应定位到 POST /subagents/followup 路由');
  const followupSlice = chatSrc.slice(followupIdx, followupIdx + 4200);
  assert.ok(followupSlice.includes('if (!checkChatScopeBody(req, res)) return;'), 'POST /subagents/followup 入口须调用 checkChatScopeBody');
  assert.ok(followupSlice.includes('clampStandardPermissionMode(req,'), 'POST /subagents/followup 须用 clampStandardPermissionMode 收紧历史/活跃权限档位');

  // 2) 运行态动态托管 standard 档下：显式传 bypassPermissions → 403 TUNNEL_SCOPE_RESTRICTED；历史 bypassPermissions/auto/dontAsk/acceptEdits → 降级 default
  const host = 'r335-std-followup.trycloudflare.com';
  setActiveManagedTunnel({
    hostname: host,
    mode: 'quick',
    accessProfile: 'standard',
    startedAt: Date.now(),
    expiresAt: Date.now() + 3600_000,
    durationMinutes: 60,
    epoch: 'r3-unit-epoch',
  });
  try {
    const makeReq = (body) => ({
      method: 'POST',
      normalizedPath: '/api/subagents/followup',
      originalUrl: '/api/subagents/followup',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host, 'cf-ray': 'r3-test', 'cf-connecting-ip': '203.0.113.55' },
      body,
    });
    for (const badMode of ['bypassPermissions', 'auto', 'dontAsk', 'acceptEdits']) {
      let statusCode = 0;
      let payload = null;
      const res = {
        setHeader() {},
        status(code) { statusCode = code; return this; },
        json(obj) { payload = obj; return this; },
      };
      const ok = checkChatScopeBody(makeReq({ permissionMode: badMode }), res);
      assert.equal(ok, false, `standard 档 /subagents/followup 显式传 ${badMode} 必须拦截`);
      assert.equal(statusCode, 403);
      assert.equal(payload?.code, 'TUNNEL_SCOPE_RESTRICTED');

      // 未显式传 permissionMode 时，历史/活会话非安全档位必须强制降级为 default
      assert.equal(clampStandardPermissionMode(makeReq({}), badMode), 'default', `standard 档历史 ${badMode} 必须收紧为 default`);
      assert.equal(resolveStandardSafePermissionMode('standard', badMode), 'default');
    }
    assert.equal(clampStandardPermissionMode(makeReq({}), 'default'), 'default');
    assert.equal(clampStandardPermissionMode(makeReq({}), 'plan'), 'plan');
    assert.equal(resolveStandardSafePermissionMode('lan-parity', 'bypassPermissions'), 'bypassPermissions');
  } finally {
    clearActiveManagedTunnel();
  }

  // 3) pruneLoginFailsMap：满额时优先淘汰未锁定 IP，完整保留正在锁定中的暴力破解源
  const now = 1_700_000_000_000;
  const fails = new Map();
  // 先插入 3 个活跃锁定 IP（最老）
  for (let i = 1; i <= 3; i += 1) {
    fails.set(`attacker-${i}`, { count: 7, until: now + 60_000, lastFailAt: now - 1000 });
  }
  // 再插入 7 个随机未锁定 IP 填满 maxEntries=10
  for (let i = 1; i <= 7; i += 1) {
    fails.set(`noise-${i}`, { count: 1, until: 0, lastFailAt: now - 500 });
  }
  pruneLoginFailsMap(fails, { now, maxEntries: 10, idleTtlMs: 15 * 60_000 });
  assert.equal(fails.size, 9, '清理后应空出 1 槽位');
  for (let i = 1; i <= 3; i += 1) {
    assert.equal(fails.has(`attacker-${i}`), true, `活跃锁定 IP attacker-${i} 绝不可被未锁定条目挤出`);
  }
  assert.equal(fails.has('noise-1'), false, '应优先淘汰最老的未锁定条目 noise-1');

  // 当全部条目均处于锁定期内时，优先淘汰 until 最早到期的条目（非 Map 插入序最老条目）
  const allLocked = new Map();
  allLocked.set('locked-oldest-long', { count: 6, until: now + 90_000, lastFailAt: now - 500 });
  allLocked.set('locked-soonest', { count: 6, until: now + 10_000, lastFailAt: now - 400 });
  allLocked.set('locked-mid', { count: 6, until: now + 50_000, lastFailAt: now - 300 });
  allLocked.set('locked-long-2', { count: 6, until: now + 80_000, lastFailAt: now - 200 });
  allLocked.set('locked-long-3', { count: 6, until: now + 70_000, lastFailAt: now - 100 });
  pruneLoginFailsMap(allLocked, { now, maxEntries: 5, idleTtlMs: 15 * 60_000 });
  assert.equal(allLocked.size, 4);
  assert.equal(allLocked.has('locked-soonest'), false, '全锁定满额时应淘汰 until 最早到期的条目');
  assert.equal(allLocked.has('locked-oldest-long'), true, '插入最老但锁定剩余最长的条目应保留');
});

await test('R4 收口：逐段路径规范化与双轨 matchesApiPrefix + standard 活跃高权限槽阻断 + ExitPlanMode 钳制 + failStart 脱敏与共享 stoppingPromise', async () => {
  // 1) 参数段含 %2f..%2f..%2fx 绝不脱离 /api 前缀；合法 .. / %2e%2e 仍正常折叠
  for (const craft of [
    '/api/sessions/%2f..%2f..%2f..%2fx',
    '/api/%2f..%2f..%2fadmin',
    '/api/Tunnel/%2f..%2f..%2fstatus',
  ]) {
    const res = normalizeRequestPath(craft);
    assert.equal(res.ok, true, `合法参数段应规范化成功: ${craft}`);
    assert.ok(res.normPath.startsWith('/api/'), `${craft} 规范化后必须保持在 /api/ 前缀内，实际 ${res.normPath}`);
  }
  assert.equal(normalizeRequestPath('/api/chat/../tunnel/start').normPath, '/api/tunnel/start');
  assert.equal(normalizeRequestPath('/api/chat/%2e%2e/tunnel/start').normPath, '/api/tunnel/start');
  assert.equal(normalizeRequestPath('/%61pi/tunnel/status').normPath, '/api/tunnel/status');

  // 双轨 OR 兜底 matchesApiPrefix
  assert.equal(matchesApiPrefix({ normalizedPath: '/other', path: '//API/tunnel/status' }, '/api'), true);
  assert.equal(matchesApiPrefix({ normalizedPath: '/api/tunnel/status', path: '/other' }, '/api'), true);
  assert.equal(matchesApiPrefix({ normalizedPath: '/api/tunnel/status', path: '/other' }, '/api/tunnel'), true);
  assert.equal(matchesApiPrefix({ normalizedPath: '/assets/app.js', path: '/assets/app.js' }, '/api'), false);

  // 2) standard 档活跃高权限槽阻断（steer / queue / promote）与 ExitPlanMode 获批钳制 default
  const stdHost = 'r335-r4-std.trycloudflare.com';
  const makeTunnelReq = (urlPath, body = {}) => ({
    method: 'POST',
    normalizedPath: urlPath,
    originalUrl: urlPath,
    path: urlPath,
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: stdHost, 'cf-ray': 'r4-unit', 'cf-connecting-ip': '203.0.113.88' },
    body,
  });
  const makeMockRes = () => {
    const state = { status: 200, body: null, headers: {} };
    return {
      state,
      headersSent: false,
      setHeader(k, v) { state.headers[k.toLowerCase()] = v; },
      status(c) { state.status = c; return this; },
      json(obj) { state.body = obj; this.headersSent = true; return this; },
    };
  };

  setActiveManagedTunnel({
    hostname: stdHost,
    mode: 'quick',
    accessProfile: 'standard',
    startedAt: Date.now(),
    expiresAt: Date.now() + 3600_000,
    durationMinutes: 60,
    epoch: 'r4-std-epoch',
  });
  try {
    // 活跃高权限槽判定
    for (const highMode of ['bypassPermissions', 'auto', 'dontAsk', 'acceptEdits']) {
      assert.equal(isActiveSlotAllowedUnderScope('standard', { guiMode: highMode, permissionMode: 'default' }), false);
      assert.equal(isActiveSlotAllowedUnderScope('standard', { guiMode: 'default', permissionMode: highMode }), false);
    }
    assert.equal(isActiveSlotAllowedUnderScope('standard', { guiMode: 'default', permissionMode: 'default' }), true);
    assert.equal(isActiveSlotAllowedUnderScope('standard', { guiMode: 'plan', permissionMode: 'plan' }), true);

    // 真实调用 createQueueHandlers 验证 queue 与 promote 命中活跃高权限槽均返 403 TUNNEL_SCOPE_RESTRICTED 且不触及 push/withdraw
    let pushed = 0;
    let withdrawn = 0;
    const highSlot = {
      sessionId: 'sess-high-r4',
      idle: false,
      closing: false,
      pumpEnded: false,
      exitCode: null,
      guiMode: 'bypassPermissions',
      permissionMode: 'bypassPermissions',
      input: { push: () => true },
    };
    const procs = new Map([['p-high', highSlot]]);
    const handlers = createQueueHandlers({
      procs,
      pushToBusySlot: () => { pushed += 1; return { status: 200, body: { ok: true, pid: 'p-high' } }; },
      ledger: {
        withdrawUuids: async () => { withdrawn += 1; return { cancelled: ['11111111-1111-4111-8111-111111111111'] }; },
        isMessageWithdrawn: () => false,
        handoffStateOf: () => ({ known: false }),
        handoffVerdictOf: () => null,
        pendingHandoffs: () => [],
      },
      liveRegistration: async () => 'none',
      sessionFileOf: async () => '',
      scanQueueEvidence: async () => ({ exists: false, processed: new Set(), cancelled: new Set() }),
      beforePushSlot: (req, res, slot) => checkActiveSlotStandardScope(req, res, slot),
    });

    const qRes = makeMockRes();
    await handlers.queue(makeTunnelReq('/api/chat/queue', {
      sessionId: 'sess-high-r4',
      uuid: '11111111-1111-4111-8111-111111111111',
      content: 'inject into high-priv slot',
    }), qRes);
    assert.equal(qRes.state.status, 403, 'standard 档 /api/chat/queue 命中活跃高权限槽须返 403');
    assert.equal(qRes.state.body?.code, 'TUNNEL_SCOPE_RESTRICTED');

    const pRes = makeMockRes();
    await handlers.promote(makeTunnelReq('/api/chat/queue/promote', {
      sessionId: 'sess-high-r4',
      uuid: '11111111-1111-4111-8111-111111111111',
      newUuid: '22222222-2222-4222-8222-222222222222',
      content: 'promote into high-priv slot',
    }), pRes);
    assert.equal(pRes.state.status, 403, 'standard 档 /api/chat/queue/promote 命中活跃高权限槽须返 403');
    assert.equal(pRes.state.body?.code, 'TUNNEL_SCOPE_RESTRICTED');
    assert.equal(pushed, 0, '被拦截时绝不得调用 pushToBusySlot');
    assert.equal(withdrawn, 0, 'promote 被前置拦截时不得撤回原队列消息');

    // steer 活跃高权限槽检查
    const sRes = makeMockRes();
    assert.equal(checkActiveSlotStandardScope(makeTunnelReq('/api/chat/steer', {}), sRes, highSlot), false);
    assert.equal(sRes.state.status, 403);
    assert.equal(sRes.state.body?.code, 'TUNNEL_SCOPE_RESTRICTED');

    // ExitPlanMode 在 standard 档下应钳制为 default
    assert.equal(shouldClampPlanExitToDefault(makeTunnelReq('/api/permissions/respond/id-1', {})), true);
    assert.equal(resolveExitPlanApprovedMode(true), 'default');
    assert.equal(resolveExitPlanApprovedMode(false), 'acceptEdits');

    // 切换 readonly-approve 同样钳制为 default
    setActiveManagedTunnel({
      hostname: stdHost,
      mode: 'quick',
      accessProfile: 'readonly-approve',
      startedAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
      durationMinutes: 60,
      epoch: 'r4-ro-epoch',
    });
    assert.equal(shouldClampPlanExitToDefault(makeTunnelReq('/api/permissions/respond/id-1', {})), true);

    // 切换 lan-parity 或本机不钳制
    setActiveManagedTunnel({
      hostname: stdHost,
      mode: 'quick',
      accessProfile: 'lan-parity',
      startedAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
      durationMinutes: 60,
      epoch: 'r4-lan-epoch',
    });
    assert.equal(shouldClampPlanExitToDefault(makeTunnelReq('/api/permissions/respond/id-1', {})), false);
  } finally {
    clearActiveManagedTunnel();
  }

  // 3) failStart 脱敏顺序（绝不泄露 Named Token）与并发 stop 等待共享 stoppingPromise
  if (process.platform !== 'win32') {
    const savedHome = process.env.HOME;
    const savedProfile = process.env.USERPROFILE;
    const savedPath = process.env.PATH;
    const tmpCfHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r335-r4-cf-'));
    try {
      const fakeBinDir = path.join(tmpCfHome, 'bin');
      fs.mkdirSync(fakeBinDir, { recursive: true });
      // 使用非 eyJ 前缀的高熵自定义 Token，确保脱敏严格依赖 activeSecrets 而非 JWT 前缀正则
      const SECRET_TOK = 'cf_custom_tok_R5_9f8e7d6c5b4a3210_SECRET_NON_JWT';
      const pidMarker = path.join(tmpCfHome, 'cf-child.pid');
      const fakeCf = path.join(fakeBinDir, 'cloudflared');
      fs.writeFileSync(fakeCf, [
        '#!/bin/sh',
        `echo "$$" > "${pidMarker}"`,
        `echo "ERR auth failed for token=${SECRET_TOK}" >&2`,
        'exit 1',
      ].join('\n'), { mode: 0o755 });

      const hostRealNetCfg = path.join(savedHome || os.homedir(), '.claude-gui', 'network.json');
      const hostRealBefore = fs.existsSync(hostRealNetCfg) ? fs.readFileSync(hostRealNetCfg) : null;

      process.env.HOME = tmpCfHome;
      process.env.USERPROFILE = tmpCfHome;
      process.env.PATH = `${fakeBinDir}:/usr/bin:/bin`;

      assert.equal(
        getNetworkConfigPath(),
        path.join(tmpCfHome, '.claude-gui', 'network.json'),
        'auth.js 必须动态求值 network.json 路径，绝不固定到宿主机 HOME',
      );

      await setPassword('R335!R4Strong#2026');
      const saved = await saveNamedTunnelConfig({ hostname: 'r4-unit.example.com', token: SECRET_TOK });
      assert.equal(saved.ok, true);

      const startRes = await startManagedTunnel({ mode: 'named' });
      assert.equal(startRes.ok, false);
      assert.equal(startRes.status, 502);
      assert.equal(startRes.code, 'TUNNEL_START_FAILED');
      assert.equal(String(startRes.error || '').includes(SECRET_TOK), false, 'failStart 返回错误中绝不得包含非 eyJ 明文 Named Token');
      const snapAfterFail = await getTunnelStatusSnapshot({ withVersion: false });
      assert.equal(String(snapAfterFail.lastError || '').includes(SECRET_TOK), false, 'status.lastError 绝不得包含非 eyJ 明文 Named Token');
      const stopRes = await stopManagedTunnel();
      assert.equal(stopRes.ok, true);
      assert.equal(stopRes.status?.state, 'stopped');
      await emergencyStopManagedTunnel();

      // 验证宿主机真实 network.json 绝对零改动
      const hostRealAfter = fs.existsSync(hostRealNetCfg) ? fs.readFileSync(hostRealNetCfg) : null;
      if (hostRealBefore === null) {
        assert.equal(hostRealAfter, null, '测试绝不得在宿主机新建 ~/.claude-gui/network.json');
      } else {
        assert.equal(Buffer.compare(hostRealBefore, hostRealAfter), 0, '测试绝不得改动宿主机 ~/.claude-gui/network.json');
      }
    } finally {
      await emergencyStopManagedTunnel().catch(() => {});
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      fs.rmSync(tmpCfHome, { recursive: true, force: true });
    }
  }
});

await test('R5 收口：双轨路径封堵 %2e%2e 折叠穿透 + mcp assertSafeName + failStart 超时 504 不变 502 与并发 stop 等退出 + followup standardScopeClamp', async () => {
  // 1) 双轨路径校验：%2e%2e 折叠绕过全封死
  const pMcpLogin = normalizeRequestPath('/api/mcp/%2e%2e/login');
  assert.equal(pMcpLogin.ok, true);
  assert.equal(pMcpLogin.normPath, '/api/login');
  assert.equal(pMcpLogin.literalPath, '/api/mcp/../login');
  assert.equal(pMcpLogin.hasDotDotSegment, true);

  // assertSafeName 显式拒绝 '.' 与 '..'
  assert.throws(() => assertSafeName('.'), (e) => e?.status === 400);
  assert.throws(() => assertSafeName('..'), (e) => e?.status === 400);
  assert.throws(() => assertSafeName(' .. '), (e) => e?.status === 400);

  // isProtectedLocalOnlyReq 零二次解码 + 双轨 OR
  assert.equal(isProtectedLocalOnlyReq({
    method: 'POST',
    normalizedPath: '/api/cli-installer/install',
    literalPath: '/api/cli-installer/install',
  }), true);
  assert.equal(isProtectedLocalOnlyReq({
    method: 'POST',
    normalizedPath: '/api/other',
    literalPath: '/api/cli-installer/install',
  }), true);
  assert.equal(isProtectedLocalOnlyReq({
    method: 'POST',
    normalizedPath: '/api/cli-installer/%2578',
    literalPath: '/api/cli-installer/%2578',
  }), false);

  // 在隔离临时 HOME 下实测 authMiddleware & localOnlyAndScopeGateMiddleware
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  const savedPath = process.env.PATH;
  const tmpR5Home = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r335-r5-'));
  const hostRealNetCfg = path.join(savedHome || os.homedir(), '.claude-gui', 'network.json');
  const hostRealBefore = fs.existsSync(hostRealNetCfg) ? fs.readFileSync(hostRealNetCfg) : null;
  try {
    process.env.HOME = tmpR5Home;
    process.env.USERPROFILE = tmpR5Home;
    await setPassword('R335!R5Guard#2026');

    const r5Host = 'r335-r5-dual.trycloudflare.com';
    setActiveManagedTunnel({
      hostname: r5Host,
      mode: 'quick',
      accessProfile: 'standard',
      startedAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
      durationMinutes: 60,
      epoch: 'r5-dual-epoch',
    });

    const runPipeline = (method, rawUrl, { authed = false } = {}) => {
      const req = {
        method,
        originalUrl: rawUrl,
        url: rawUrl,
        path: rawUrl.split('?')[0],
        socket: { remoteAddress: '127.0.0.1' },
        headers: {
          host: r5Host,
          'cf-ray': 'r5-ray',
          'cf-connecting-ip': '203.0.113.95',
        },
      };
      const out = { status: 200, body: null, passed: false };
      const res = {
        setHeader() {},
        status(c) { out.status = c; return this; },
        json(obj) { out.body = obj; return this; },
      };
      let step1 = false;
      pathNormalizationMiddleware(req, res, () => { step1 = true; });
      if (!step1) return out;
      if (!authed) {
        let step2 = false;
        authMiddleware(req, res, () => { step2 = true; });
        if (!step2) return out;
        out.passed = true;
        return out;
      }
      let step3 = false;
      localOnlyAndScopeGateMiddleware(req, res, () => { step3 = true; });
      if (step3) out.passed = true;
      return out;
    };

    // ① POST /api/mcp/%2e%2e/login 匿名访问必须 401（绝不命中 /api/login 免登录）
    const mcpBypass = runPipeline('POST', '/api/mcp/%2e%2e/login', { authed: false });
    assert.equal(mcpBypass.passed, false);
    assert.equal(mcpBypass.status, 401, 'POST /api/mcp/%2e%2e/login 必须返 401 绝不免登录穿透');

    // 正常 POST /api/login 放行
    const normalLogin = runPipeline('POST', '/api/login', { authed: false });
    assert.equal(normalLogin.passed, true);

    // ② 已登录访问 DELETE /api/computer-use/session-grants/%2e%2e/%2e%2e (与 3 层 %2e%2e) 及 backups/%2e%2e/reveal 均返 403 LOCAL_ONLY
    for (const [m, u] of [
      ['DELETE', '/api/computer-use/session-grants/%2e%2e/%2e%2e'],
      ['DELETE', '/api/computer-use/session-grants/%2e%2e/%2e%2e/%2e%2e'],
      ['POST', '/api/sessions/s1/backups/%2e%2e/reveal'],
    ]) {
      const r = runPipeline(m, u, { authed: true });
      assert.equal(r.passed, false, `${m} ${u} 必须拦截`);
      assert.equal(r.status, 403, `${m} ${u} 应返 403，实际 ${r.status}`);
      assert.equal(r.body?.code, 'LOCAL_ONLY', `${m} ${u} 应返 LOCAL_ONLY，实际 ${r.body?.code}`);
    }

    // ③ standard 档正向白名单双轨 AND 禁 '..' 段
    const stdDotDot = runPipeline('GET', '/api/mcp/%2e%2e/sessions', { authed: true });
    assert.equal(stdDotDot.passed, false);
    assert.equal(stdDotDot.status, 403);
    assert.equal(stdDotDot.body?.code, 'TUNNEL_SCOPE_RESTRICTED');

    // ④ isActiveSlotAllowedUnderScope 同步核查 sdkMode；pruneLoginFailsMap 抗 NaN/Infinity
    assert.equal(isActiveSlotAllowedUnderScope('standard', {
      guiMode: 'default',
      permissionMode: 'default',
      effectiveMode: 'default',
      sdkMode: 'bypassPermissions',
    }), false, 'slot.sdkMode 为高权限时 standard 档必须拒绝');
    assert.equal(isStandardManagedTunnelReq({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: r5Host, 'cf-ray': 'r5-ray' },
    }), true);

    const nanMap = new Map([
      ['bad-nan', { count: 6, until: Number.NaN, lastFailAt: Date.now() }],
      ['locked-real', { count: 6, until: Date.now() + 60_000, lastFailAt: Date.now() }],
    ]);
    pruneLoginFailsMap(nanMap, { now: Date.now(), maxEntries: 2, idleTtlMs: 15 * 60_000 });
    assert.equal(nanMap.has('locked-real'), true);
    assert.equal(nanMap.has('bad-nan'), false);

    // ⑤ subagents/followup standardScopeClamp + ExitPlanMode 回执校验静态锚点
    const chatSrc = fs.readFileSync(new URL('../../server/routes/chat.js', import.meta.url), 'utf8');
    assert.ok(chatSrc.includes('standardScopeClamp: true'), 'POST /subagents/followup 须在 standard 档透传 standardScopeClamp');
    assert.ok(chatSrc.includes('req?.[INTERNAL_TURN]?.standardScopeClamp === true'), 'handleChatPostInner 须识别 standardScopeClamp 不被 INTERNAL_TURN 跳过');
    assert.ok(chatSrc.includes("parsePermissionModeReceipt('default', rawReceipt"), 'ExitPlanMode 钳制 default 须核验 setPermissionMode 回执');

    clearActiveManagedTunnel();

    // ⑥ 延迟退出伪子进程实测：启动超时严格保持 504 TUNNEL_START_TIMEOUT（绝不被 exit 重入改为 502），且并发 stop 严格等待子进程彻底退出
    if (process.platform !== 'win32') {
      const fakeBinDir = path.join(tmpR5Home, 'bin');
      fs.mkdirSync(fakeBinDir, { recursive: true });
      const NON_JWT_TOK = 'cf_timeout_tok_R5_z9y8x7w6v5u4t3s2_PLAIN_SECRET';
      const pidFile = path.join(tmpR5Home, 'slow-cf.pid');
      const fakeSlowCf = path.join(fakeBinDir, 'cloudflared');
      fs.writeFileSync(fakeSlowCf, [
        '#!/bin/sh',
        'if [ "$1" = "--warmup" ]; then exit 0; fi',
        `echo "$$" > "${pidFile}"`,
        `trap 'sleep 0.45; exit 143' TERM INT`,
        `echo "INF starting slow fake cloudflared token=${NON_JWT_TOK}" >&2`,
        'while true; do sleep 0.05; done',
      ].join('\n'), { mode: 0o755 });
      // 预热一次消除 macOS 新建可执行脚本首次 execve 的 syspolicyd 扫描冷启动延迟
      execFileSync(fakeSlowCf, ['--warmup']);

      process.env.PATH = `${fakeBinDir}:/usr/bin:/bin`;
      const savedNamed = await saveNamedTunnelConfig({ hostname: 'r5-timeout.example.com', token: NON_JWT_TOK });
      assert.equal(savedNamed.ok, true);

      // 触发 800ms 启动超时，精准等待进入 failStart 的 stopping 杀树阶段（持续 ≥450ms）后立刻并发调用 stopManagedTunnel()
      const startP = startManagedTunnel({ mode: 'named', startTimeoutMs: 800 });
      let sawStopping = false;
      const waitDeadline = Date.now() + 5000;
      while (Date.now() < waitDeadline) {
        const snap = await getTunnelStatusSnapshot({ withVersion: false });
        if (snap.state === 'stopping') {
          sawStopping = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(sawStopping, true, '超时触发 failStart 后应进入 stopping 杀树阶段');

      const stopP = stopManagedTunnel();
      const [startOut, stopOut] = await Promise.all([startP, stopP]);

      assert.equal(startOut.ok, false);
      assert.equal(startOut.status, 504, `启动超时必须严格保持 504 而非被 exit 重入改成 502，实际 ${startOut.status} (${startOut.code})`);
      assert.equal(startOut.code, 'TUNNEL_START_TIMEOUT');
      assert.equal(String(startOut.error || '').includes(NON_JWT_TOK), false, '超时错误绝不得泄露非 eyJ 令牌');

      assert.equal(stopOut.ok, true, `并发 stop 应等旧子进程退出后返回 ok:true，实际 ${JSON.stringify(stopOut)}`);
      assert.equal(stopOut.status?.state, 'stopped');

      // 并发 stop 返回那一刻，伪子进程必须已经彻底退出
      const recordedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      assert.ok(Number.isInteger(recordedPid) && recordedPid > 0, '应记录到慢退出伪子进程 PID');
      let stillAlive = true;
      try {
        process.kill(recordedPid, 0);
      } catch (e) {
        if (e?.code === 'ESRCH') stillAlive = false;
      }
      assert.equal(stillAlive, false, `并发 stop 返回 200 时子进程(${recordedPid})必须已彻底退出`);

      // 验证连续新世代使用另一非 eyJ 令牌失败时，旧世代绝不误清本代 activeSecrets
      const NEXT_GEN_TOK = 'cf_gen2_tok_R5_a1b2c3d4e5f60718_NEXT_SECRET';
      fs.writeFileSync(fakeSlowCf, [
        '#!/bin/sh',
        `echo "ERR gen2 failed with token=${NEXT_GEN_TOK}" >&2`,
        'exit 1',
      ].join('\n'), { mode: 0o755 });
      await saveNamedTunnelConfig({ hostname: 'r5-gen2.example.com', token: NEXT_GEN_TOK });
      const gen2Out = await startManagedTunnel({ mode: 'named' });
      assert.equal(gen2Out.ok, false);
      assert.equal(gen2Out.status, 502);
      assert.equal(String(gen2Out.error || '').includes(NEXT_GEN_TOK), false, '新世代 failStart 必须完整脱敏非 eyJ 令牌');
      const gen2Snap = await getTunnelStatusSnapshot({ withVersion: false });
      assert.equal(String(gen2Snap.lastError || '').includes(NEXT_GEN_TOK), false, '新世代 lastError 必须完整脱敏非 eyJ 令牌');
    }

    // ⑦ 跨代保护校验：宿主机真实 network.json 全程零变动
    const hostRealAfter = fs.existsSync(hostRealNetCfg) ? fs.readFileSync(hostRealNetCfg) : null;
    if (hostRealBefore === null) {
      assert.equal(hostRealAfter, null, 'R5 测试绝不得在宿主机新建 ~/.claude-gui/network.json');
    } else {
      assert.equal(Buffer.compare(hostRealBefore, hostRealAfter), 0, 'R5 测试绝不得改动宿主机 ~/.claude-gui/network.json');
    }
  } finally {
    clearActiveManagedTunnel();
    await emergencyStopManagedTunnel().catch(() => {});
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
    fs.rmSync(tmpR5Home, { recursive: true, force: true });
  }
});

await test('R6 收口：%3f/%23 段重编码堵截断绕过 + ExitPlanMode/空闲槽冷启守卫 + 停机宽限期跨代日志脱敏零污染', async () => {
  // 1) %3f / %23 段重编码与双保险 hasDotDotSegment 拦截
  const pQ1 = normalizeRequestPath('/api/mcp/a%3f/%2e%2e/sessions');
  assert.equal(pQ1.ok, true);
  assert.equal(pQ1.literalPath, '/api/mcp/a%3f/../sessions', '段内 ? 必须重编码为 %3f，防止截断隐藏后续 .. 段');
  assert.equal(pQ1.hasDotDotSegment, true);

  const pQ2 = normalizeRequestPath('/api/sessions/a%3f/%2e%2e/backups/b1');
  assert.equal(pQ2.ok, true);
  assert.equal(pQ2.literalPath, '/api/sessions/a%3f/../backups/b1');
  assert.equal(pQ2.hasDotDotSegment, true);

  const pHash = normalizeRequestPath('/api/sessions/a%23b/messages');
  assert.equal(pHash.ok, true);
  assert.equal(pHash.normPath, '/api/sessions/a%23b/messages');

  // mcp assertSafeName 同步拒绝包含 '..' 的服务器名
  assert.throws(() => assertSafeName('a..b'), (e) => e?.status === 400);

  const runScopeGate = (profile, method, rawUrl) => {
    const r6Host = 'r335-r6-scope.trycloudflare.com';
    setActiveManagedTunnel({
      hostname: r6Host,
      mode: 'quick',
      accessProfile: profile,
      startedAt: Date.now(),
      expiresAt: Date.now() + 3600_000,
      durationMinutes: 60,
      epoch: `r6-${profile}`,
    });
    const req = {
      method,
      originalUrl: rawUrl,
      url: rawUrl,
      path: rawUrl.split('?')[0],
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: r6Host, 'cf-ray': 'r6-ray', 'cf-connecting-ip': '203.0.113.96' },
    };
    const out = { status: 200, body: null, passed: false };
    const res = {
      setHeader() {},
      status(c) { out.status = c; return this; },
      json(obj) { out.body = obj; return this; },
    };
    let s1 = false;
    pathNormalizationMiddleware(req, res, () => { s1 = true; });
    if (!s1) return out;
    localOnlyAndScopeGateMiddleware(req, res, () => { out.passed = true; });
    return out;
  };

  try {
    const stdBypass = runScopeGate('standard', 'GET', '/api/mcp/a%3f/%2e%2e/sessions');
    assert.equal(stdBypass.passed, false);
    assert.equal(stdBypass.status, 403);
    assert.equal(stdBypass.body?.code, 'TUNNEL_SCOPE_RESTRICTED');

    const roBypass = runScopeGate('readonly-approve', 'GET', '/api/sessions/a%3f/%2e%2e/backups/b1');
    assert.equal(roBypass.passed, false);
    assert.equal(roBypass.status, 403);
    assert.equal(roBypass.body?.code, 'TUNNEL_SCOPE_RESTRICTED');
  } finally {
    clearActiveManagedTunnel();
  }

  // 2) chat.js：ExitPlanMode 更新 slot.sdkMode + 缺 setPermissionMode fail-closed + tryReuseIdleSlot 无条件中止高权限空闲槽
  const chatSrc = fs.readFileSync(new URL('../../server/routes/chat.js', import.meta.url), 'utf8');
  const exitIdx = chatSrc.indexOf('const nextMode = resolveExitPlanApprovedMode(');
  assert.ok(exitIdx > 0, '应定位到 ExitPlanMode 获批分支');
  const exitSlice = chatSrc.slice(exitIdx, exitIdx + 2400);
  assert.ok(
    exitSlice.includes("if (typeof slot.query?.setPermissionMode !== 'function')") && exitSlice.includes("behavior: 'deny'"),
    'ExitPlanMode 钳制 default 缺 setPermissionMode 时必须 fail-closed 返回 deny',
  );
  assert.ok(
    exitSlice.includes('slot.sdkMode = nextMode;'),
    'ExitPlanMode 正常批准分支必须同步更新 slot.sdkMode = nextMode',
  );
  assert.ok(
    chatSrc.includes("if (isStandardScopeClamped && !isActiveSlotAllowedUnderScope('standard', s)) {\n            abortUnswitchedSlot(s);"),
    'tryReuseIdleSlot 在 standard 档下遇高权限空闲槽必须无条件中止转冷启',
  );

  // 3) cloudflared-tunnel.js：停机宽限期 SIGTERM 输出含非 eyJ 令牌绝不污染下一世代 tailLog / lastError，且宿主机 network.json 零变动
  if (process.platform !== 'win32') {
    const savedHome = process.env.HOME;
    const savedProfile = process.env.USERPROFILE;
    const savedPath = process.env.PATH;
    const tmpR6Home = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r335-r6-cf-'));
    const hostRealNetCfg = path.join(savedHome || os.homedir(), '.claude-gui', 'network.json');
    const hostRealBefore = fs.existsSync(hostRealNetCfg) ? fs.readFileSync(hostRealNetCfg) : null;
    try {
      const fakeBinDir = path.join(tmpR6Home, 'bin');
      fs.mkdirSync(fakeBinDir, { recursive: true });
      const GEN1_TOK = 'cf_r6_gen1_secret_token_9876543210_NON_JWT';
      const GRACE_MARKER = 'R6_GEN1_GRACE_TERM_LOG_MARKER';
      const fakeCf = path.join(fakeBinDir, 'cloudflared');

      // 第 1 代：注册成功后挂起，收到 SIGTERM 时在宽限期刷出包含非 eyJ 令牌的日志再退出
      fs.writeFileSync(fakeCf, [
        '#!/bin/sh',
        'if [ "$1" = "--warmup" ]; then exit 0; fi',
        `trap 'echo "ERR ${GRACE_MARKER} leaked=${GEN1_TOK}" >&2; sleep 0.25; exit 143' TERM INT`,
        'echo "INF Registered tunnel connection connIndex=0" >&2',
        'while true; do sleep 0.05; done',
      ].join('\n'), { mode: 0o755 });
      execFileSync(fakeCf, ['--warmup']);

      process.env.HOME = tmpR6Home;
      process.env.USERPROFILE = tmpR6Home;
      process.env.PATH = `${fakeBinDir}:/usr/bin:/bin`;

      await setPassword('R335!R6Strong#2026');
      await saveNamedTunnelConfig({ hostname: 'r6-gen1.example.com', token: GEN1_TOK });

      const s1 = await startManagedTunnel({ mode: 'named' });
      assert.equal(s1.ok, true, `第 1 代启动应成功，实际 ${JSON.stringify(s1)}`);
      assert.equal(s1.status?.state, 'running');

      const stop1 = await stopManagedTunnel();
      assert.equal(stop1.ok, true);
      assert.equal(stop1.status?.state, 'stopped');

      // 立即切换第 2 代为早退失败，验证其 error 与 lastError 绝不被第 1 代 SIGTERM 宽限期日志或非 eyJ 令牌污染
      fs.writeFileSync(fakeCf, [
        '#!/bin/sh',
        'echo "ERR gen2 clean failure only" >&2',
        'exit 1',
      ].join('\n'), { mode: 0o755 });
      const s2 = await startManagedTunnel({ mode: 'quick' });
      assert.equal(s2.ok, false);
      assert.equal(s2.status, 502);
      assert.equal(String(s2.error || '').includes(GEN1_TOK), false, '第 2 代错误绝不得包含第 1 代非 eyJ 令牌');
      assert.equal(String(s2.error || '').includes(GRACE_MARKER), false, '第 2 代错误绝不得包含第 1 代宽限期日志');
      const snap2 = await getTunnelStatusSnapshot({ withVersion: false });
      assert.equal(String(snap2.lastError || '').includes(GEN1_TOK), false);
      assert.equal(String(snap2.lastError || '').includes(GRACE_MARKER), false);

      const hostRealAfter = fs.existsSync(hostRealNetCfg) ? fs.readFileSync(hostRealNetCfg) : null;
      if (hostRealBefore === null) {
        assert.equal(hostRealAfter, null, 'R6 测试绝不得在宿主机新建 ~/.claude-gui/network.json');
      } else {
        assert.equal(Buffer.compare(hostRealBefore, hostRealAfter), 0, 'R6 测试绝不得改动宿主机 ~/.claude-gui/network.json');
      }
    } finally {
      await emergencyStopManagedTunnel().catch(() => {});
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      fs.rmSync(tmpR6Home, { recursive: true, force: true });
    }
  }
});

await test('四大敏感目录整目录判定（含不存在子路径与软链指向 ~/.ssh）', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r335-unit-sens-'));
  try {
    fs.mkdirSync(path.join(tmpHome, '.ssh'));
    fs.mkdirSync(path.join(tmpHome, '.claude-gui'));
    fs.mkdirSync(path.join(tmpHome, 'workspace'));
    let dirSymlinkCreated = false;
    try {
      fs.symlinkSync(
        path.join(tmpHome, '.ssh'),
        path.join(tmpHome, 'workspace', 'link-ssh'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      dirSymlinkCreated = true;
    } catch (err) {
      if (process.platform !== 'win32' || (err?.code !== 'EPERM' && err?.code !== 'EACCES')) throw err;
    }

    assert.equal(await isRemoteSensitiveHomePath(path.join(tmpHome, '.ssh', 'nonexistent.key'), null, { home: tmpHome }), true);
    assert.equal(await isRemoteSensitiveHomePath(path.join(tmpHome, '.claude-gui', 'tunnel-config.json'), null, { home: tmpHome }), true);
    assert.equal(await isRemoteSensitiveHomePath(path.join(tmpHome, '.gnupg', 'secring.gpg'), null, { home: tmpHome }), true);
    assert.equal(await isRemoteSensitiveHomePath(path.join(tmpHome, '.aws', 'credentials'), null, { home: tmpHome }), true);
    if (dirSymlinkCreated) {
      assert.equal(await isRemoteSensitiveHomePath(path.join(tmpHome, 'workspace', 'link-ssh', 'ghost'), null, { home: tmpHome }), true);
    }
    assert.equal(await isRemoteSensitiveHomePath(path.join(tmpHome, 'workspace', 'notes.md'), null, { home: tmpHome }), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

console.log(`PASS check-r335-tunnel-and-ssh (${passed} test groups passed)`);
