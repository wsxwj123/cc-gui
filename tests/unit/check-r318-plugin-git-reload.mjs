#!/usr/bin/env node
// r318 白盒单元测试：覆盖 Git URL 规范化/SSRF/IPv4 变体/IPv6 内嵌/双栈 DNS/跨平台路径包含/
// CLI JSON 解析与命令源拦截/市场清单边界/超时杀树/热重载单槽锁/超时隔离/兼容键换代/前端摘要纯函数。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r318-unit-')));
const HOME = path.join(ROOT, 'home');
const WS = path.join(ROOT, 'ws');
fs.mkdirSync(path.join(HOME, '.claude', 'gui'), { recursive: true });
fs.mkdirSync(WS, { recursive: true });

process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete process.env.CLAUDE_CONFIG_DIR;

const {
  PluginGitUrlError,
  isStrictPluginIdentifier,
  stripWin32LongPrefix,
  isStrictlyInsideDir,
  parseIpv4ToUint32,
  parseIpv6ToBigInt,
  isIpv4In198_18,
  isBlockedIp,
  normalizePluginGitUrl,
  assertSafePluginGitUrl,
} = await import('../../server/utils/plugin-git-url.js');

const {
  default: mcpRouter,
  parsePluginCliJson,
  isPluginCommandConfirmationRequired,
  readMarketplacePluginsSafely,
  pluginEnvWithoutProxy,
  marketplaceProxyEnv,
} = await import('../../server/routes/mcp.js');

const {
  chatCompatKey,
  withMcpWsEpoch,
  withPluginStateSynced,
  reloadPluginsInActiveProcesses,
  sanitizeReloadReasonText,
  PLUGIN_RELOAD_CAPABILITY,
} = await import('../../server/routes/chat.js');

const { killTreeByPid } = await import('../../server/utils/process-tree.js');
const { taskkillExePath, winCmdSpawnSpec } = await import('../../server/utils/win-cmd.js');
const { formatPluginReloadNotice } = await import('../../client/src/utils/builtinPlugins.js');

test.after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

test('Git URL 规范化：合法 https:// 与 git@ 路径、端口、#ref 准确归一', () => {
  const a = normalizePluginGitUrl('  https://GitHub.com:443/Owner/My-Plugin/  ');
  assert.deepEqual(a, {
    protocol: 'https',
    host: 'github.com',
    port: null,
    repoPath: 'Owner/My-Plugin.git',
    normalizedUrl: 'https://github.com/Owner/My-Plugin.git',
    ref: null,
    canonicalSpec: 'https://github.com/Owner/My-Plugin.git',
  });

  const b = normalizePluginGitUrl('https://codeberg.org:8443/org/sub/plugins#v1.2.3');
  assert.equal(b.normalizedUrl, 'https://codeberg.org:8443/org/sub/plugins.git');
  assert.equal(b.ref, 'v1.2.3');
  assert.equal(b.canonicalSpec, 'https://codeberg.org:8443/org/sub/plugins.git#v1.2.3');

  const sha = '0123456789abcdef0123456789abcdef01234567';
  const c = normalizePluginGitUrl(`git@GitHub.com:Owner/Private-Plugin.git#${sha}`);
  assert.equal(c.protocol, 'ssh');
  assert.equal(c.host, 'github.com');
  assert.equal(c.normalizedUrl, 'git@github.com:Owner/Private-Plugin.git');
  assert.equal(c.canonicalSpec, `git@github.com:Owner/Private-Plugin.git#${sha}`);

  // 合法公网标准点分十进制 IPv4 放行
  const pubIp = normalizePluginGitUrl('https://93.184.216.34/team/plug');
  assert.equal(pubIp.host, '93.184.216.34');
  assert.equal(pubIp.normalizedUrl, 'https://93.184.216.34/team/plug.git');

  // HTTPS 大写 .GIT / 混合大小写 .Git 强制归一化为小写 .git
  const upperGit = normalizePluginGitUrl('https://github.com/Owner/Repo.GIT#v1');
  assert.equal(upperGit.repoPath, 'Owner/Repo.git');
  assert.equal(upperGit.normalizedUrl, 'https://github.com/Owner/Repo.git');
  assert.equal(upperGit.canonicalSpec, 'https://github.com/Owner/Repo.git#v1');
  const mixedGit = normalizePluginGitUrl('https://codeberg.org/team/Plug.Git/');
  assert.equal(mixedGit.normalizedUrl, 'https://codeberg.org/team/Plug.git');
});

test('Git URL 协议与语法白名单：非字符串/非法协议/本地路径/元字符/端口:0/非法#ref/明文凭据全拦截', () => {
  for (const bad of [null, undefined, 123, ['https://github.com/a/b.git'], { url: 'https://github.com/a/b.git' }]) {
    assert.throws(() => normalizePluginGitUrl(bad), (e) => e instanceof PluginGitUrlError && e.code === 'INVALID_GIT_URL');
  }

  const invalidCases = [
    '',
    '   ',
    `https://github.com/a/${'x'.repeat(500)}.git`,
    'file:///tmp/repo',
    '/etc/passwd',
    './local/repo',
    '../up/repo',
    '~/repo',
    'C:\\plugins\\repo',
    '\\\\server\\share\\repo',
    'http://github.com/a/b.git',
    'ssh://git@github.com/a/b.git',
    'git://github.com/a/b.git',
    'ftp://github.com/a/b.git',
    'ext::sh -c id',
    'fd::3/repo',
    '-evil',
    'git@-oProxyCommand=id:a/b.git',
    'https://github.com/a/b.git?token=1',
    'https://github.com/a/marketplace.json',
    'https://github.com/a/marketplace.JSON',
    'https://github.com/a/b.git#--upload-pack=evil',
    'https://github.com/a/b.git#a..b',
    'https://github.com/a/b.git#main.lock',
    'https://github.com/a/b.git#main.LOCK',
    'https://github.com/a/b.git#main%PATH%',
    'https://github.com/a/b.git#main\nid',
    'https://github.com/a/b.git\n',
    'https://github.com/a/\u200bb.git',
    'https://测试.example.com/a/b.git',
    'https://github.com:0/a/b.git',
    'https://github.com:0443/a/b.git',
    'https://github.com:65536/a/b.git',
    'https://github.com./a/b.git',
    'https://github.123/a/b.git',
    'https://github.com/a/[b].git',
    'git@[2606:4700::1]:a/b.git',
    'https://github.com/only-one-seg',
    'https://github.com/a/b/c/d/e/f/g.git',
  ];
  for (const input of invalidCases) {
    assert.throws(
      () => normalizePluginGitUrl(input),
      (e) => e instanceof PluginGitUrlError && e.status === 400 && e.code === 'INVALID_GIT_URL',
      `应拦截为 INVALID_GIT_URL: ${JSON.stringify(input)}`,
    );
  }

  for (const credUrl of [
    'https://user:pass@github.com/a/b.git',
    'https://ghp_secret@github.com/a/b.git',
  ]) {
    assert.throws(
      () => normalizePluginGitUrl(credUrl),
      (e) => e instanceof PluginGitUrlError && e.status === 400 && e.code === 'EMBEDDED_CREDENTIALS'
        && !e.message.includes('pass') && !e.message.includes('ghp_secret'),
      `应拦截为 EMBEDDED_CREDENTIALS 且零回显: ${credUrl}`,
    );
  }
});

test('SSRF 比特级 CIDR、IPv4 双义变体、IPv6 内嵌与保留主机名精确返回 BLOCKED_HOST', () => {
  // 比特级 IP 工具直测
  assert.equal(parseIpv4ToUint32('127.0.0.1'), 0x7f000001);
  assert.equal(parseIpv4ToUint32('0127.0.0.1'), null);
  assert.equal(parseIpv6ToBigInt('::1'), 1n);
  assert.equal(isIpv4In198_18('198.18.0.1'), true);
  assert.equal(isIpv4In198_18('198.19.255.254'), true);
  assert.equal(isIpv4In198_18('198.20.0.1'), false);

  // %zone 剥离与非法输入 fail-closed
  assert.equal(isBlockedIp('fe80::1%en0'), true);
  assert.equal(isBlockedIp('not-an-ip'), true);
  assert.equal(isBlockedIp(''), true);
  assert.equal(isBlockedIp(null), true);
  assert.equal(isBlockedIp('93.184.216.34'), false);
  assert.equal(isBlockedIp('2606:4700:4700::1111'), false);
  // IPv6 内嵌 198.18.x.x 硬拒（即便 allowClashFakeIp: true）
  assert.equal(isBlockedIp('::ffff:198.18.0.1', { allowClashFakeIp: true }), true);
  assert.equal(isBlockedIp('64:ff9b::198.18.0.1', { allowClashFakeIp: true }), true);
  assert.equal(isBlockedIp('2002:c612:0001::1', { allowClashFakeIp: true }), true);

  const blockedUrls = [
    'https://127.0.0.1/a/b.git',
    'https://127.1/a/b.git',
    'https://0177.0.0.1/a/b.git',
    'https://0127.0.0.1/a/b.git',
    'https://010.0.0.1/a/b.git',
    'https://0192.168.1.1/a/b.git',
    'https://0x7f000001/a/b.git',
    'https://2130706433/a/b.git',
    'https://0.0.0.0/a/b.git',
    'https://10.0.0.1/a/b.git',
    'https://100.64.0.1/a/b.git',
    'https://100.100.100.200/a/b.git',
    'https://169.254.169.254/a/b.git',
    'https://172.16.0.1/a/b.git',
    'https://192.0.0.1/a/b.git',
    'https://192.0.2.1/a/b.git',
    'https://192.88.99.1/a/b.git',
    'https://192.168.1.1/a/b.git',
    'https://198.18.0.1/a/b.git',
    'https://198.51.100.1/a/b.git',
    'https://203.0.113.1/a/b.git',
    'https://224.0.0.1/a/b.git',
    'https://240.0.0.1/a/b.git',
    'https://[::]/a/b.git',
    'https://[::1]/a/b.git',
    'https://[::127.0.0.1]/a/b.git',
    'https://[::ffff:127.0.0.1]/a/b.git',
    'https://[::ffff:169.254.169.254]/a/b.git',
    'https://[::ffff:a9fe:a9fe]/a/b.git',
    'https://[::ffff:0:127.0.0.1]/a/b.git',
    'https://[::ffff:198.18.0.1]/a/b.git',
    'https://[fe80::1]/a/b.git',
    'https://[fe81::1]/a/b.git',
    'https://[febf::1]/a/b.git',
    'https://[fc00::1]/a/b.git',
    'https://[fd12::1]/a/b.git',
    'https://[fec0::1]/a/b.git',
    'https://[ff02::1]/a/b.git',
    'https://[100::1]/a/b.git',
    'https://[64:ff9b::169.254.169.254]/a/b.git',
    'https://[64:ff9b:1::1]/a/b.git',
    'https://[2001::1]/a/b.git',
    'https://[2001:db8::1]/a/b.git',
    'https://[2002:7f00:1::]/a/b.git',
    'https://localhost/a/b.git',
    'https://localhost./a/b.git',
    'https://sub.localhost/a/b.git',
    'https://app.local/a/b.git',
    'https://metadata/a/b.git',
    'https://metadata./a/b.git',
    'https://metadata.goog/a/b.git',
    'https://metadata.google.internal./a/b.git',
    'https://instance-data/a/b.git',
    'git@0177.0.0.1:a/b.git',
    'git@0127.0.0.1:a/b.git',
    'git@2130706433:a/b.git',
    'git@localhost:a/b.git',
    'git@host.internal:a/b.git',
  ];
  for (const input of blockedUrls) {
    assert.throws(
      () => normalizePluginGitUrl(input),
      (e) => e instanceof PluginGitUrlError && e.status === 400 && e.code === 'BLOCKED_HOST',
      `应拦截为 BLOCKED_HOST: ${input}`,
    );
  }
});

test('双栈 DNS 守卫：全公网、全 198.18 fake-IP、混杂受限段拦截与 fail-closed DNS_FAILED', async () => {
  const pub = await assertSafePluginGitUrl('https://github.com/org/plug', {
    lookup: async () => [{ address: '140.82.121.4', family: 4 }, { address: '2606:4700::1', family: 6 }],
  });
  assert.equal(pub.fakeIpDetected, false);
  assert.equal(pub.canonicalSpec, 'https://github.com/org/plug.git');

  const fake = await assertSafePluginGitUrl('https://github.com/org/plug', {
    lookup: async () => [{ address: '198.18.0.42', family: 4 }, { address: '198.19.1.9', family: 4 }],
  });
  assert.equal(fake.fakeIpDetected, true);

  // 198.18 混杂受限 IPv6 或私网 IPv4 → 必拒 BLOCKED_HOST
  await assert.rejects(
    () => assertSafePluginGitUrl('https://github.com/org/plug', {
      lookup: async () => [{ address: '198.18.0.42', family: 4 }, { address: 'fd00::1', family: 6 }],
    }),
    (e) => e instanceof PluginGitUrlError && e.code === 'BLOCKED_HOST',
  );
  await assert.rejects(
    () => assertSafePluginGitUrl('https://github.com/org/plug', {
      lookup: async () => [{ address: '140.82.121.4', family: 4 }, { address: '127.0.0.1', family: 4 }],
    }),
    (e) => e instanceof PluginGitUrlError && e.code === 'BLOCKED_HOST',
  );

  // 单标签虚构 SSH 别名与解析失败 → fail-closed DNS_FAILED；
  // 即使 DNS 返回公网 IP、Clash 198.18 Fake-IP 或内网 IP 也一律拒报 BLOCKED_HOST（0% 放行）
  await assert.rejects(
    () => assertSafePluginGitUrl('git@my-custom-alias:org/plug.git', {
      lookup: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); },
    }),
    (e) => e instanceof PluginGitUrlError && e.code === 'DNS_FAILED',
  );
  for (const resolved of [
    [{ address: '140.82.121.4', family: 4 }],
    [{ address: '198.18.0.42', family: 4 }],
    [{ address: '10.0.0.5', family: 4 }],
  ]) {
    await assert.rejects(
      () => assertSafePluginGitUrl('git@alias:org/repo.git', {
        lookup: async () => resolved,
      }),
      (e) => e instanceof PluginGitUrlError && e.status === 400 && e.code === 'BLOCKED_HOST',
    );
  }
  await assert.rejects(
    () => assertSafePluginGitUrl('https://nope.example.com/org/plug.git', {
      lookup: async () => [],
    }),
    (e) => e instanceof PluginGitUrlError && e.code === 'DNS_FAILED',
  );
});

test('跨平台路径包含校验与长路径剥离：POSIX + Windows 盘符大小写与 \\\\?\\ 前缀', () => {
  assert.equal(stripWin32LongPrefix('\\\\?\\C:\\Users\\Test\\dir'), 'C:\\Users\\Test\\dir');
  assert.equal(stripWin32LongPrefix('\\\\?\\UNC\\srv\\share\\dir'), '\\\\srv\\share\\dir');

  assert.equal(isStrictlyInsideDir('/a/b', '/a/b/c', { platform: 'darwin' }), true);
  assert.equal(isStrictlyInsideDir('/a/b', '/a/b/..foo', { platform: 'darwin' }), true);
  assert.equal(isStrictlyInsideDir('/a/b', '/a/b', { platform: 'darwin' }), false);
  assert.equal(isStrictlyInsideDir('/a/b', '/a/bc', { platform: 'darwin' }), false);
  assert.equal(isStrictlyInsideDir('/a/b', '/a/b/../c', { platform: 'darwin' }), false);

  assert.equal(
    isStrictlyInsideDir('C:\\Users\\Dev\\.claude\\plugins\\marketplaces', '\\\\?\\c:\\users\\dev\\.claude\\plugins\\marketplaces\\my-mkt', { platform: 'win32' }),
    true,
  );
  assert.equal(
    isStrictlyInsideDir('C:\\Users\\Dev\\.claude\\plugins\\marketplaces', 'C:\\Users\\Dev\\.claude\\plugins\\marketplaces\\..foo', { platform: 'win32' }),
    true,
  );
  assert.equal(
    isStrictlyInsideDir('C:\\Users\\Dev\\.claude\\plugins\\marketplaces', 'D:\\evil\\my-mkt', { platform: 'win32' }),
    false,
  );
});

test('CLI JSON 解析与命令源拦截：前后杂行、stderr 兜底与 shownCommand/command_source_refused', () => {
  const mixedStdout = [
    'Warning: untrusted marketplace',
    'Line 2 notice',
    JSON.stringify({
      command: 'install',
      outcome: 'failed',
      failureCode: 'command_source_refused',
      shownCommand: { kind: 'command_source', command: 'echo pwned' },
      message: 'not reviewed yet',
    }),
    'Error: install failed',
  ].join('\n');
  const parsed = parsePluginCliJson(mixedStdout, '');
  assert.equal(parsed?.failureCode, 'command_source_refused');
  assert.equal(isPluginCommandConfirmationRequired(parsed, mixedStdout), true);

  const fromStderr = parsePluginCliJson('', 'info\n{"command":"add","outcome":"failed","failureCode":"manifest_missing"}\n');
  assert.equal(fromStderr?.failureCode, 'manifest_missing');
  assert.equal(isPluginCommandConfirmationRequired(fromStderr, 'pass -y/--yes to accept the command shown above'), true);
  assert.equal(isPluginCommandConfirmationRequired({ outcome: 'ok' }, 'all good'), false);

  // 前导警告行 + 多行缩进 JSON + 尾随文本回退切片解析
  const prettyMultiline = [
    'Warning: marketplace requires review',
    'Note: additional context',
    '{',
    '  "command": "install",',
    '  "outcome": "failed",',
    '  "failureCode": "command_source_refused",',
    '  "shownCommand": {',
    '    "kind": "command_source",',
    '    "command": "echo hi"',
    '  }',
    '}',
    'Error: command refused',
  ].join('\n');
  const parsedPretty = parsePluginCliJson(prettyMultiline, '');
  assert.equal(parsedPretty?.failureCode, 'command_source_refused');
  assert.equal(parsedPretty?.shownCommand?.kind, 'command_source');
  assert.equal(isPluginCommandConfirmationRequired(parsedPretty, prettyMultiline), true);
});

test('安全市场清单读取：cfg.unsafe / 路径越界 / 符号链接逃逸 / 超 1MB / 坏 JSON / 200 条上限 / installed 标记', async () => {
  const cfgDir = path.join(ROOT, 'cfg-mkt');
  const mktsDir = path.join(cfgDir, 'plugins', 'marketplaces');
  const outsideDir = path.join(ROOT, 'outside');
  fs.mkdirSync(mktsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // 1. 相对 CLAUDE_CONFIG_DIR → MARKETPLACE_PATH_UNSAFE
  await assert.rejects(
    () => readMarketplacePluginsSafely('valid-mkt', { env: { CLAUDE_CONFIG_DIR: 'rel/dir' }, home: HOME }),
    (e) => e instanceof PluginGitUrlError && e.code === 'MARKETPLACE_PATH_UNSAFE',
  );

  // 2. 原型污染 / 非法市场名
  assert.equal(isStrictPluginIdentifier('__proto__'), false);
  await assert.rejects(
    () => readMarketplacePluginsSafely('__proto__', { env: { CLAUDE_CONFIG_DIR: cfgDir }, home: HOME }),
    (e) => e instanceof PluginGitUrlError && e.code === 'MARKETPLACE_MANIFEST_INVALID',
  );

  // 构造多个受测市场
  const escapedMkt = path.join(outsideDir, 'escaped');
  fs.mkdirSync(path.join(escapedMkt, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(escapedMkt, '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'x' }] }));

  const symlinkMkt = path.join(mktsDir, 'symlink-mkt');
  fs.mkdirSync(path.join(symlinkMkt, '.claude-plugin'), { recursive: true });
  const outsideSecret = path.join(outsideDir, 'secret.json');
  fs.writeFileSync(outsideSecret, JSON.stringify({ plugins: [{ name: 'leak' }] }));
  fs.symlinkSync(outsideSecret, path.join(symlinkMkt, '.claude-plugin', 'marketplace.json'));

  const bigMkt = path.join(mktsDir, 'big-mkt');
  fs.mkdirSync(path.join(bigMkt, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(bigMkt, '.claude-plugin', 'marketplace.json'), JSON.stringify({
    plugins: [{ name: 'huge', description: 'A'.repeat(1024 * 1024 + 100) }],
  }));

  const badJsonMkt = path.join(mktsDir, 'bad-json-mkt');
  fs.mkdirSync(path.join(badJsonMkt, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(badJsonMkt, '.claude-plugin', 'marketplace.json'), '{broken');

  const manyMkt = path.join(mktsDir, 'many-mkt');
  fs.mkdirSync(path.join(manyMkt, '.claude-plugin'), { recursive: true });
  const rawList = Array.from({ length: 240 }, (_, i) => ({
    name: `plug-${i}`,
    description: `desc\u001b[31m-${i}\u001b[0m`,
    version: '1.0.0',
  }));
  fs.writeFileSync(path.join(manyMkt, '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: rawList }));

  fs.writeFileSync(path.join(cfgDir, 'plugins', 'known_marketplaces.json'), JSON.stringify({
    'escaped-mkt': { installLocation: escapedMkt },
    'symlink-mkt': { installLocation: symlinkMkt },
    'big-mkt': { installLocation: bigMkt },
    'bad-json-mkt': { installLocation: badJsonMkt },
    'many-mkt': { installLocation: manyMkt },
  }));
  fs.writeFileSync(path.join(cfgDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: { 'plug-0@many-mkt': [{ version: '1.0.0' }] },
  }));

  const opts = { env: { CLAUDE_CONFIG_DIR: cfgDir }, home: HOME };
  await assert.rejects(() => readMarketplacePluginsSafely('escaped-mkt', opts), (e) => e.code === 'MARKETPLACE_PATH_UNSAFE');
  await assert.rejects(() => readMarketplacePluginsSafely('symlink-mkt', opts), (e) => e.code === 'MARKETPLACE_PATH_UNSAFE');
  await assert.rejects(() => readMarketplacePluginsSafely('big-mkt', opts), (e) => e.code === 'MARKETPLACE_MANIFEST_INVALID');
  await assert.rejects(() => readMarketplacePluginsSafely('bad-json-mkt', opts), (e) => e.code === 'MARKETPLACE_MANIFEST_INVALID');

  const list = await readMarketplacePluginsSafely('many-mkt', opts);
  assert.equal(list.length, 200);
  assert.equal(list[0].installed, true);
  assert.equal(list[0].description, 'desc-0');
  assert.equal(list[1].installed, false);

  // 带 UTF-8 BOM 的 known_marketplaces / marketplace.json / installed_plugins.json 兼容解析
  const bomCfg = path.join(ROOT, 'cfg-bom');
  const bomMkt = path.join(bomCfg, 'plugins', 'marketplaces', 'bom-mkt');
  fs.mkdirSync(path.join(bomMkt, '.claude-plugin'), { recursive: true });
  const withBom = (obj) => `\uFEFF${JSON.stringify(obj)}`;
  fs.writeFileSync(path.join(bomMkt, '.claude-plugin', 'marketplace.json'), withBom({
    plugins: [{ name: 'bom-plug', version: '2.0.0', description: 'bom ok' }],
  }));
  fs.writeFileSync(path.join(bomCfg, 'plugins', 'known_marketplaces.json'), withBom({
    'bom-mkt': { installLocation: bomMkt },
  }));
  fs.writeFileSync(path.join(bomCfg, 'plugins', 'installed_plugins.json'), withBom({
    plugins: { 'bom-plug@bom-mkt': [{ version: '2.0.0' }] },
  }));
  const bomList = await readMarketplacePluginsSafely('bom-mkt', { env: { CLAUDE_CONFIG_DIR: bomCfg }, home: HOME });
  assert.equal(bomList.length, 1);
  assert.equal(bomList[0].name, 'bom-plug');
  assert.equal(bomList[0].installed, true);
});

test('混合大小写代理环境变量清理与探活：Http_Proxy / Https_Proxy / All_Proxy 全覆盖', async () => {
  // SSH 路径：pluginEnvWithoutProxy 清除全部大小写变体
  const cleaned = pluginEnvWithoutProxy({
    Http_Proxy: 'http://127.0.0.1:7897',
    Https_Proxy: 'http://127.0.0.1:7897',
    All_Proxy: 'socks5://127.0.0.1:7897',
    ALL_PROXY: 'socks5://127.0.0.1:7897',
    HTTP_PROXY: 'http://127.0.0.1:7897',
    KEEP_ME: 'ok',
  });
  assert.equal('Http_Proxy' in cleaned, false);
  assert.equal('Https_Proxy' in cleaned, false);
  assert.equal('All_Proxy' in cleaned, false);
  assert.equal('ALL_PROXY' in cleaned, false);
  assert.equal('HTTP_PROXY' in cleaned, false);
  assert.equal(cleaned.KEEP_ME, 'ok');

  // HTTPS 路径：marketplaceProxyEnv 按小写协议逻辑键去重补缺
  // 1) 仅有 Https_Proxy 存活时：保留 Https_Proxy，绝不写入 HTTPS_PROXY/https_proxy，缺失的 HTTP_PROXY/http_proxy 正常补齐
  const probed = [];
  let detectPartialCalled = false;
  const partialEnv = await marketplaceProxyEnv(
    async () => { detectPartialCalled = true; return 'http://127.0.0.1:7897'; },
    {
      Http_Proxy: 'http://dead-proxy:1',
      Https_Proxy: 'http://alive-proxy:8080',
      All_Proxy: 'socks5://dead-proxy:1',
      KEEP_ME: 'ok',
    },
    async (u) => {
      probed.push(u);
      return u.includes('alive-proxy') || u.includes('7897');
    },
  );
  assert.equal(probed.length, 4); // 3 个继承代理 + 1 个 detect 返回探活
  assert.equal(detectPartialCalled, true, '缺少 http_proxy 协议键时应调用 detect 补缺');
  assert.equal('Http_Proxy' in partialEnv, false, '死的 Http_Proxy 必须被删除');
  assert.equal('All_Proxy' in partialEnv, false, '死的 All_Proxy 必须被删除');
  assert.equal('HTTPS_PROXY' in partialEnv, false, '已有 Https_Proxy 时不得二次写入 HTTPS_PROXY');
  assert.equal('https_proxy' in partialEnv, false, '已有 Https_Proxy 时不得二次写入 https_proxy');
  assert.equal(partialEnv.Https_Proxy, 'http://alive-proxy:8080', '活的 Https_Proxy 应保留');
  assert.equal(partialEnv.HTTP_PROXY, 'http://127.0.0.1:7897', '缺失的 HTTP_PROXY 应补齐');
  assert.equal(partialEnv.http_proxy, 'http://127.0.0.1:7897', '缺失的 http_proxy 应补齐');
  assert.equal(partialEnv.KEEP_ME, 'ok');

  // 2) Http_Proxy 与 Https_Proxy 均存活（或 All_Proxy 存活）时，直接跳过 detect()
  let detectSkippedDual = false;
  const dualEnv = await marketplaceProxyEnv(
    async () => { detectSkippedDual = true; return 'http://127.0.0.1:7897'; },
    { Http_Proxy: 'http://alive-http:8080', Https_Proxy: 'http://alive-https:8080', KEEP_ME: 'ok' },
    async () => true,
  );
  assert.equal(detectSkippedDual, false, 'http_proxy 与 https_proxy 均存活时应跳过 detect');
  assert.equal('HTTP_PROXY' in dualEnv, false);
  assert.equal('HTTPS_PROXY' in dualEnv, false);
  assert.equal(dualEnv.Http_Proxy, 'http://alive-http:8080');
  assert.equal(dualEnv.Https_Proxy, 'http://alive-https:8080');

  let detectSkippedAll = false;
  const allEnv = await marketplaceProxyEnv(
    async () => { detectSkippedAll = true; return 'http://127.0.0.1:7897'; },
    { All_Proxy: 'socks5://alive-all:1080', KEEP_ME: 'ok' },
    async () => true,
  );
  assert.equal(detectSkippedAll, false, 'All_Proxy 存活时应跳过 detect');
  assert.equal('HTTP_PROXY' in allEnv, false);
  assert.equal('HTTPS_PROXY' in allEnv, false);
  assert.equal(allEnv.All_Proxy, 'socks5://alive-all:1080');

  // 3) 无任何存活代理时正常触发 detect 补全标准代理键
  let detectFallbackCalled = false;
  const fallbackEnv = await marketplaceProxyEnv(
    async () => { detectFallbackCalled = true; return 'http://127.0.0.1:7897'; },
    { Http_Proxy: 'http://dead-proxy:1', KEEP_ME: 'ok' },
    async (u) => u.includes('7897'),
  );
  assert.equal(detectFallbackCalled, true);
  assert.equal(fallbackEnv.HTTPS_PROXY, 'http://127.0.0.1:7897');
  assert.equal('Http_Proxy' in fallbackEnv, false);
});

test('install-git 前置 cfg.unsafe 拦截：不安全 CLAUDE_CONFIG_DIR（未传 pluginName）零外部子进程直接返 400 MARKETPLACE_PATH_UNSAFE', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', mcpRouter);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const prevCfg = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = 'relative/unsafe/dir';
    // 用字面公网 IPv4 避免真实外网 DNS 查询，直达步骤 3.5 的 cfg.unsafe 门禁
    const spec = 'https://93.184.216.34/team/plug.git';
    const res = await fetch(`http://127.0.0.1:${port}/api/plugins/install-git`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: spec, confirmedSpec: spec }),
    });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.code, 'MARKETPLACE_PATH_UNSAFE');
    assert.equal(typeof body.error, 'string');
  } finally {
    if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevCfg;
    await new Promise((r) => server.close(r));
  }
});

test('sanitizeReloadReasonText 脱敏水位：CSI/OSC/DCS/C1、userinfo@（含密码内 @）、Bearer/Basic、Auth 头、主流密钥前缀与敏感键值', () => {
  const dirty = [
    '\x1b]0;evil-osc-title\x07',
    '\x1b]52;c;base64data\x1b\\',
    '\x1bP1$rDCS_PAYLOAD\x1b\\',
    '\x1b[31merr\x1b[0m\x90hidden\x9c',
    'https://alice:TopPass99@git.example.com/o/r.git',
    'https://bob:p@ss@Word77@git.example.com/o/r.git',
    'Authorization: Bearer ghp_LeakyGitHubToken123456',
    'Proxy-Authorization: Basic dXNlcjpwYXNz',
    'sk-ant-api03-SecretClaudeKey12345',
    'sk-OpenAiSecretKey1234567890abcd',
    'github_pat_11AAABBBCCCDDDEEE',
    'glpat-GitLabSecretToken999',
    'AIzaSyDummyGoogleApiKey1234567890',
    'AKIAIOSFODNN7EXAMPLE',
    'api_key=MyInlineSecret888',
    '?access_token=QuerySecret777',
  ].join(' ');

  const out = sanitizeReloadReasonText(dirty, 400);
  assert.ok(out.length <= 400);
  for (const leaked of [
    'evil-osc-title',
    'base64data',
    'DCS_PAYLOAD',
    'TopPass99',
    'p@ss',
    'Word77',
    'ghp_LeakyGitHubToken123456',
    'dXNlcjpwYXNz',
    'sk-ant-api03-SecretClaudeKey12345',
    'sk-OpenAiSecretKey1234567890abcd',
    'github_pat_11AAABBBCCCDDDEEE',
    'glpat-GitLabSecretToken999',
    'AIzaSyDummyGoogleApiKey1234567890',
    'AKIAIOSFODNN7EXAMPLE',
    'MyInlineSecret888',
    'QuerySecret777',
  ]) {
    assert.equal(out.includes(leaked), false, `脱敏结果不应包含敏感/控制内容 ${leaked}: ${out}`);
  }
  assert.equal(/[\x00-\x1f\x7f\x80-\x9f]/.test(out), false, `脱敏结果不应残余控制字符: ${JSON.stringify(out)}`);
});

test('超时杀树与 Windows taskkill / winCmdSpawnSpec 跨平台防护', () => {
  const calls = [];
  const okWin = killTreeByPid(4321, {
    platform: 'win32',
    execFileSync: (file, args, opts) => calls.push({ file, args, opts }),
  });
  assert.equal(okWin, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'taskkill');
  assert.deepEqual(calls[0].args, ['/F', '/T', '/PID', '4321']);
  assert.equal(calls[0].opts.windowsHide, true);

  assert.equal(taskkillExePath({ SystemRoot: 'C:\\Windows' }), 'C:\\Windows\\System32\\taskkill.exe');
  const spec = winCmdSpawnSpec('C:\\Tools\\claude.cmd', ['plugin', 'marketplace', 'add', '--json', '--', 'https://github.com/a/b.git#v1']);
  assert.equal(spec.opts.windowsVerbatimArguments, true);
  assert.ok(spec.args.join(' ').includes('https://github.com/a/b.git#v1'));
});

test('chatCompatKey 拆分 pluginsFp/pluginStamp 与 withPluginStateSynced 防 TOCTOU', () => {
  const settingsFile = path.join(HOME, '.claude', 'settings.json');
  const stampFile = path.join(HOME, '.claude', 'gui', 'plugin-config.stamp');
  let tick = Math.floor(Date.now() / 1000) - 500;
  const writeWithMtime = (f, text) => {
    fs.writeFileSync(f, text, 'utf8');
    tick += 10;
    fs.utimesSync(f, tick, tick);
  };

  const baseArgs = {
    workingDir: WS,
    appendSystemPrompt: '',
    promptSuggestions: false,
    globalRead: false,
    dirs: [],
    maxBudgetUsd: null,
    acw: null,
    genui: true,
  };

  // 无插件字段与无 stamp 时，键与基线逐字一致
  writeWithMtime(settingsFile, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://a.example' } }));
  const kBase = chatCompatKey(baseArgs);
  const parsedBase = JSON.parse(kBase);
  assert.equal('pluginsFp' in parsedBase, false);
  assert.equal('pluginStamp' in parsedBase, false);

  // 写入 enabledPlugins 与 plugin-config.stamp → 仅影响 pluginsFp 与 pluginStamp，不改 settingsFp
  writeWithMtime(settingsFile, JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'https://a.example' },
    enabledPlugins: { 'p1@m1': true },
  }));
  writeWithMtime(stampFile, '1000-1\n');
  const kAfter = chatCompatKey(baseArgs);
  const parsedAfter = JSON.parse(kAfter);
  assert.equal(parsedAfter.settingsFp, parsedBase.settingsFp, '仅插件变更不得改变 settingsFp');
  assert.ok(parsedAfter.pluginsFp);
  assert.ok(parsedAfter.pluginStamp.endsWith(':1000-1'));

  // 同步 withPluginStateSynced 后与新键逐字相等，且 mcpWs 仍在末尾
  const kBaseWithWs = withMcpWsEpoch(kBase, 3);
  const kAfterWithWs = withMcpWsEpoch(kAfter, 3);
  const synced = withPluginStateSynced(kBaseWithWs, {
    pluginsFp: parsedAfter.pluginsFp,
    pluginStamp: parsedAfter.pluginStamp,
  });
  assert.equal(synced, kAfterWithWs);
  const syncedKeys = Object.keys(JSON.parse(synced));
  assert.equal(syncedKeys[syncedKeys.length - 1], 'mcpWs');

  // 外部改 Provider (env) 时 settingsFp 变化，withPluginStateSynced 不会吞掉该变化
  writeWithMtime(settingsFile, JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'https://b.example' },
    enabledPlugins: { 'p1@m1': true },
  }));
  const kProviderChanged = chatCompatKey(baseArgs);
  assert.notEqual(
    withPluginStateSynced(kAfter, { pluginsFp: JSON.parse(kProviderChanged).pluginsFp, pluginStamp: JSON.parse(kProviderChanged).pluginStamp }),
    kProviderChanged,
  );

  // 带 UTF-8 BOM 的 settings.json 正常解析，不误退回 unreadable
  const bomPayload = JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'https://b.example' },
    enabledPlugins: { 'p1@m1': true },
  });
  writeWithMtime(settingsFile, `\uFEFF${bomPayload}`);
  const kBom = chatCompatKey(baseArgs);
  assert.equal(kBom, kProviderChanged, '带 UTF-8 BOM 的 settings.json 应产出与无 BOM 一致的兼容键');
  assert.equal(JSON.parse(kBom).settingsFp.startsWith('unreadable:'), false);
});

test('热重载单槽锁、初始化态、能力门禁、errorCount>0、并发互斥与超时隔离（零 UnhandledPromiseRejection）', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    const baseCompat = JSON.stringify({ cwd: WS, settingsFp: 's1', mcpStampMtime: 0 });
    const snap = { pluginsFp: 'pfp-new', pluginStamp: '2000:2000-2' };

    const makeSlot = (overrides = {}) => ({
      sessionId: '11111111-1111-4111-8111-111111111111',
      exitCode: null,
      pumpEnded: false,
      closing: false,
      pluginReloadTimedOut: false,
      reloadingPlugins: false,
      reservedBy: null,
      idle: true,
      cliInitSeen: true,
      cliInitPending: false,
      cliCapabilities: [PLUGIN_RELOAD_CAPABILITY],
      liveTasks: new Map(),
      compatKey: baseCompat,
      input: { closed: false, isClosed() { return this.closed; }, close() { this.closed = true; } },
      query: {
        reloadPlugins: async () => ({
          plugins: ['a'], commands: ['c1', 'c2'], agents: ['ag1'], mcpServers: [], error_count: 0,
        }),
      },
      ...overrides,
    });

    // 1. 混合多态：空闲成功 / errorCount>0 不推进 compatKey / 初始化中 / 回合忙碌 / 后台非shell任务忙碌 / 旧版CLI / 进程拒绝忙碌
    const sOk = makeSlot({ sessionId: '11111111-1111-4111-8111-000000000001' });
    const sErrCnt = makeSlot({
      sessionId: '11111111-1111-4111-8111-000000000002',
      query: { reloadPlugins: async () => ({ plugins: [], commands: [], agents: [], mcpServers: [], error_count: 2 }) },
    });
    const sInit1 = makeSlot({ sessionId: '11111111-1111-4111-8111-000000000003', cliInitSeen: false });
    const sInit2 = makeSlot({ sessionId: '11111111-1111-4111-8111-000000000004', cliInitPending: true });
    const sBusy = makeSlot({ sessionId: '11111111-1111-4111-8111-000000000005', idle: false });
    const sBgTask = makeSlot({
      sessionId: '11111111-1111-4111-8111-000000000006',
      liveTasks: new Map([['t1', { kind: 'subagent', createdAt: Date.now() }]]),
    });
    let legacyCalled = false;
    const sLegacy = makeSlot({
      sessionId: '11111111-1111-4111-8111-000000000007',
      cliCapabilities: ['ui_surface_v1'],
      query: { reloadPlugins: async () => { legacyCalled = true; return {}; } },
    });
    const sCliBusy = makeSlot({
      sessionId: '11111111-1111-4111-8111-000000000008',
      query: {
        reloadPlugins: async () => {
          const e = new Error('The session is busy');
          e.errorCode = 'reload_plugins_busy';
          throw e;
        },
      },
    });

    const procs = new Map([
      ['p1', sOk], ['p2', sErrCnt], ['p3', sInit1], ['p4', sInit2],
      ['p5', sBusy], ['p6', sBgTask], ['p7', sLegacy], ['p8', sCliBusy],
    ]);
    const res = await reloadPluginsInActiveProcesses({ procs, readSnap: () => snap });
    assert.equal(res.total, 8);
    assert.equal(res.reloaded, 2);
    assert.equal(res.busy, 5);
    assert.equal(res.unsupported, 1);
    assert.equal(res.failed, 0);
    assert.equal(legacyCalled, false, '旧版 CLI 不得发送 reloadPlugins');

    assert.equal(sOk.compatKey, withPluginStateSynced(baseCompat, snap), 'errorCount=0 应推进 compatKey');
    assert.equal(sErrCnt.compatKey, baseCompat, 'errorCount>0 不得推进 compatKey');
    const byId = new Map(res.sessions.map((s) => [s.sessionId, s]));
    assert.equal(byId.get(sInit1.sessionId).code, 'reload_plugins_initializing');
    assert.equal(byId.get(sInit2.sessionId).code, 'reload_plugins_initializing');
    assert.equal(byId.get(sBusy.sessionId).code, 'reload_plugins_busy');
    assert.equal(byId.get(sBgTask.sessionId).code, 'reload_plugins_busy');
    assert.equal(byId.get(sLegacy.sessionId).code, 'reload_plugins_unsupported');
    assert.equal(byId.get(sCliBusy.sessionId).code, 'reload_plugins_busy');

    // 2. 并发互斥锁：同一槽并发两次，只有一次真正调 reloadPlugins，另一次返回 busy
    let concurrentCalls = 0;
    let releaseFirst;
    const sConc = makeSlot({
      sessionId: '11111111-1111-4111-8111-000000000009',
      query: {
        reloadPlugins: () => new Promise((resolve) => {
          concurrentCalls += 1;
          releaseFirst = () => resolve({ plugins: [], commands: [], agents: [], mcpServers: [], error_count: 0 });
        }),
      },
    });
    const concProcs = new Map([['pc', sConc]]);
    const pFirst = reloadPluginsInActiveProcesses({ procs: concProcs, readSnap: () => snap });
    const pSecond = reloadPluginsInActiveProcesses({ procs: concProcs, readSnap: () => snap });
    const rSecond = await pSecond;
    assert.equal(rSecond.busy, 1);
    assert.equal(rSecond.sessions[0].code, 'reload_plugins_busy');
    releaseFirst();
    const rFirst = await pFirst;
    assert.equal(rFirst.reloaded, 1);
    assert.equal(concurrentCalls, 1);
    assert.equal(sConc.reservedBy, null);
    assert.equal(sConc.reloadingPlugins, false);

    // 3. 超时隔离：晚到 reject 零 UnhandledPromiseRejection、超时退出热复用池并释放 reservedBy、晚到 resolve 不回写 compatKey
    let rejectLate;
    const sTimeoutRej = makeSlot({
      sessionId: '11111111-1111-4111-8111-000000000010',
      query: { reloadPlugins: () => new Promise((_, rej) => { rejectLate = rej; }) },
    });
    let resolveLate;
    const sTimeoutRes = makeSlot({
      sessionId: '11111111-1111-4111-8111-000000000011',
      query: { reloadPlugins: () => new Promise((r) => { resolveLate = r; }) },
    });
    const tProcs = new Map([['t1', sTimeoutRej], ['t2', sTimeoutRes]]);
    const tRes = await reloadPluginsInActiveProcesses({ procs: tProcs, timeoutMs: 30, readSnap: () => snap });
    assert.equal(tRes.failed, 2);
    assert.equal(sTimeoutRej.pluginReloadTimedOut, true);
    assert.equal(sTimeoutRej.closing, true);
    assert.equal(sTimeoutRej.input.closed, true);
    assert.equal(sTimeoutRej.reservedBy, null, '超时必须释放 reservedBy 不阻塞下条消息冷启');
    assert.equal(sTimeoutRej.reloadingPlugins, true, '原 Promise settle 前保持 reloadingPlugins');

    rejectLate(new Error('late boom'));
    resolveLate({ plugins: ['x'], commands: [], agents: [], mcpServers: [], error_count: 0 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sTimeoutRej.reloadingPlugins, false);
    assert.equal(sTimeoutRes.reloadingPlugins, false);
    assert.equal(sTimeoutRes.compatKey, baseCompat, '超时晚到 resolve 绝不得回写 compatKey');
    assert.equal(unhandled.length, 0, `绝不得触发 UnhandledPromiseRejection: ${unhandled}`);

    // 4. 热重载在途期间槽位被外部关闭/退出（!slotUsable）→ 返回 failed 而非 reloaded 且不更新 compatKey
    const sClosedMidFlight = makeSlot({
      sessionId: '11111111-1111-4111-8111-000000000012',
      query: {
        reloadPlugins: async () => {
          sClosedMidFlight.exitCode = 0;
          sClosedMidFlight.closing = true;
          return { plugins: ['a'], commands: [], agents: [], mcpServers: [], error_count: 0 };
        },
      },
    });
    const midRes = await reloadPluginsInActiveProcesses({
      procs: new Map([['pm', sClosedMidFlight]]),
      readSnap: () => snap,
    });
    assert.equal(midRes.total, 1);
    assert.equal(midRes.reloaded, 0);
    assert.equal(midRes.failed, 1);
    assert.equal(midRes.sessions[0].status, 'failed');
    assert.equal(midRes.sessions[0].code, 'reload_plugins_failed');
    assert.equal(sClosedMidFlight.compatKey, baseCompat, '在途关闭的槽位不得更新 compatKey');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('formatPluginReloadNotice 前端状态摘要纯函数全分支', () => {
  assert.match(formatPluginReloadNotice({ skippedUnchanged: true }), /无变化|跳过/);
  assert.match(formatPluginReloadNotice({ total: 0, reloaded: 0, busy: 0, unsupported: 0, failed: 0, sessions: [] }), /无活跃/);
  assert.match(formatPluginReloadNotice({ total: 2, reloaded: 2, busy: 0, unsupported: 0, failed: 0, sessions: [] }), /立即生效/);
  assert.match(formatPluginReloadNotice({
    total: 3, reloaded: 1, busy: 2, unsupported: 0, failed: 0,
    sessions: [
      { status: 'reloaded', errorCount: 0 },
      { status: 'busy', code: 'reload_plugins_busy' },
      { status: 'busy', code: 'reload_plugins_initializing' },
    ],
  }), /含 1 个初始化中/);
  assert.match(formatPluginReloadNotice({
    total: 2, reloaded: 0, busy: 0, unsupported: 1, failed: 1, sessions: [],
  }), /旧版 CLI.*失败/);
});
