// r335 纯黑盒验收（三）：远程主机 SSH 管理、安全防注入、受控探测与本机托管 SSH 终端（T15–T21）
// 依据：.devflow/r335-cloudflared-tunnel-and-remote-host-接口.md（§1.4, §1.5, §3, §4.2, S4, S14–S18）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startIsolatedServer,
  httpRaw,
  tunnelHeaders,
  tunnelLogin,
  openWs,
  createSshKeyFile,
  assertNoStoreJson,
  assertNoSecretWindows,
  assertPidsExited,
  setStrongTunnelPassword,
  uniq,
  waitFor,
  sleep,
} from './lib.mjs';

const srv = await startIsolatedServer({ tag: 't15-t21' });

after(async () => {
  await srv.stop();
});

async function resetHosts(instance = srv) {
  try { fs.rmSync(instance.remoteHostsPath, { force: true }); } catch { /* 忽略 */ }
  const r = await instance.api('GET', '/api/remote-hosts');
  if (r.status === 200 && Array.isArray(r.json?.hosts)) {
    for (const h of r.json.hosts) {
      await instance.api('DELETE', `/api/remote-hosts/${encodeURIComponent(h.id)}`).catch(() => {});
    }
  }
}

test('T15 [远程主机·CRUD、默认值、0600 落盘、32 台上限与配置损坏保护] 中文别名/裸 IPv6/部分更新保留原值/409 CORRUPTED', async () => {
  await resetHosts();
  const key1 = createSshKeyFile(srv.home, 'id_ed25519_t15', { mode: 0o600 });

  // 1) 初始空列表与响应头
  const init = await srv.api('GET', '/api/remote-hosts');
  assert.equal(init.status, 200, `GET /api/remote-hosts 应返 200，实际 ${init.status}: ${init.text}`);
  assertNoStoreJson(init, 'GET /api/remote-hosts');
  assert.equal(init.json?.ok, true);
  assert.equal(init.json?.sshBinary?.available, true);
  assert.equal(init.json?.sshBinary?.source, 'system');
  assert.equal(init.json?.sshBinary?.agentSupported, true);
  assert.equal(init.json?.maxHosts, 32);
  assert.deepEqual(init.json?.hosts, []);

  // 2) POST 新增（省略 port/remoteWorkdir/hostKeyPolicy，使用中文别名 + 裸 IPv6）
  const created = await srv.api('POST', '/api/remote-hosts', {
    alias: 'GPU 开发机-Alpha',
    host: '2001:db8::1',
    username: 'dev_01',
    authMode: 'key',
    identityFile: key1.tildePath,
  });
  assert.equal(created.status, 201, `新增远程主机应返 201，实际 ${created.status}: ${created.text}`);
  assertNoStoreJson(created, 'POST /api/remote-hosts');
  assert.equal(created.json?.ok, true);
  const h1 = created.json?.host;
  assert.ok(h1?.id);
  assert.equal(h1.alias, 'GPU 开发机-Alpha');
  assert.equal(h1.host, '2001:db8::1');
  assert.equal(h1.port, 22);
  assert.equal(h1.remoteWorkdir, null);
  assert.equal(h1.hostKeyPolicy, 'accept-new');
  assert.equal(h1.lastProbe, null);

  // 落盘文件存在且权限 0600
  assert.equal(fs.existsSync(srv.remoteHostsPath), true, '应持久化至 ~/.claude-gui/remote-hosts.json');
  if (process.platform !== 'win32') {
    const mode = fs.statSync(srv.remoteHostsPath).mode & 0o777;
    assert.equal(mode, 0o600, `remote-hosts.json 权限必须为 0600，实际 0${mode.toString(8)}`);
  }

  // 3) 忽略大小写重名 → 409 SSH_ALIAS_DUPLICATE
  const dup = await srv.api('POST', '/api/remote-hosts', {
    alias: 'gpu 开发机-alpha',
    host: '10.0.0.2',
    username: 'dev',
    authMode: 'agent',
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.json?.code, 'SSH_ALIAS_DUPLICATE');

  // 4) PUT 编辑：先设自定义 port/workdir/strict，再省略这三项验证保留原值，最后清空 workdir 并切 agent 自动清除 identityFile
  const up1 = await srv.api('PUT', `/api/remote-hosts/${encodeURIComponent(h1.id)}`, {
    alias: 'GPU 开发机-Alpha',
    host: '10.0.1.25',
    port: 2222,
    username: 'dev_01',
    authMode: 'key',
    identityFile: key1.tildePath,
    remoteWorkdir: '~/workspace/app',
    hostKeyPolicy: 'strict',
  });
  assert.equal(up1.status, 200);
  assert.equal(up1.json?.host?.port, 2222);
  assert.equal(up1.json?.host?.remoteWorkdir, '~/workspace/app');
  assert.equal(up1.json?.host?.hostKeyPolicy, 'strict');

  const upPreserve = await srv.api('PUT', `/api/remote-hosts/${encodeURIComponent(h1.id)}`, {
    alias: 'GPU 开发机-Beta',
    host: '10.0.1.25',
    username: 'dev_01',
    authMode: 'key',
    identityFile: key1.tildePath,
  });
  assert.equal(upPreserve.status, 200);
  assert.equal(upPreserve.json?.host?.alias, 'GPU 开发机-Beta');
  assert.equal(upPreserve.json?.host?.port, 2222, 'PUT 省略 port 须保留原值');
  assert.equal(upPreserve.json?.host?.remoteWorkdir, '~/workspace/app', 'PUT 省略 remoteWorkdir 须保留原值');
  assert.equal(upPreserve.json?.host?.hostKeyPolicy, 'strict', 'PUT 省略 hostKeyPolicy 须保留原值');

  // 切为 agent 且仍带非空 identityFile → 400 SSH_INVALID_INPUT
  const badAgent = await srv.api('PUT', `/api/remote-hosts/${encodeURIComponent(h1.id)}`, {
    alias: 'GPU 开发机-Beta',
    host: '10.0.1.25',
    username: 'dev_01',
    authMode: 'agent',
    identityFile: key1.tildePath,
  });
  assert.equal(badAgent.status, 400);
  assert.equal(badAgent.json?.code, 'SSH_INVALID_INPUT');

  // 合法切为 agent + 显式清空 remoteWorkdir
  const upClear = await srv.api('PUT', `/api/remote-hosts/${encodeURIComponent(h1.id)}`, {
    alias: 'GPU 开发机-Beta',
    host: '10.0.1.25',
    username: 'dev_01',
    authMode: 'agent',
    remoteWorkdir: '',
  });
  assert.equal(upClear.status, 200);
  assert.equal(upClear.json?.host?.authMode, 'agent');
  assert.equal(upClear.json?.host?.identityFile ?? null, null, '切为 agent 后须自动清除旧私钥路径');
  assert.equal(upClear.json?.host?.remoteWorkdir, null, '显式空串须清空 remoteWorkdir');

  const putMissing = await srv.api('PUT', '/api/remote-hosts/nonexistent-host-id', {
    alias: 'X',
    host: '10.0.0.9',
    username: 'dev',
    authMode: 'agent',
  });
  assert.equal(putMissing.status, 404);
  assert.equal(putMissing.json?.code, 'SSH_HOST_NOT_FOUND');

  // 5) 删除与重复删除 404
  const del1 = await srv.api('DELETE', `/api/remote-hosts/${encodeURIComponent(h1.id)}`);
  assert.equal(del1.status, 200);
  assert.deepEqual(del1.json, { ok: true, id: h1.id });
  const del2 = await srv.api('DELETE', `/api/remote-hosts/${encodeURIComponent(h1.id)}`);
  assert.equal(del2.status, 404);
  assert.equal(del2.json?.code, 'SSH_HOST_NOT_FOUND');

  // 6) 上限 32 台，第 33 台返 409 SSH_HOST_LIMIT_REACHED
  for (let i = 1; i <= 32; i += 1) {
    const r = await srv.api('POST', '/api/remote-hosts', {
      alias: `LimitHost-${i}`,
      host: `10.10.0.${i}`,
      username: 'dev',
      authMode: 'agent',
    });
    assert.equal(r.status, 201, `第 ${i} 台主机应创建成功，实际 ${r.status}: ${r.text}`);
  }
  const host33 = await srv.api('POST', '/api/remote-hosts', {
    alias: 'LimitHost-33',
    host: '10.10.0.33',
    username: 'dev',
    authMode: 'agent',
  });
  assert.equal(host33.status, 409);
  assert.equal(host33.json?.code, 'SSH_HOST_LIMIT_REACHED');

  // 7) 损坏配置文件 → 409 SSH_CONFIG_CORRUPTED 且绝不静默覆盖
  const corruptRaw = '{corrupted-remote-hosts-json';
  fs.writeFileSync(srv.remoteHostsPath, corruptRaw, { mode: 0o600 });
  const corruptGet = await srv.api('GET', '/api/remote-hosts');
  assert.equal(corruptGet.status, 409);
  assert.equal(corruptGet.json?.code, 'SSH_CONFIG_CORRUPTED');
  assert.equal(fs.readFileSync(srv.remoteHostsPath, 'utf8'), corruptRaw, '损坏配置文件绝不可被静默覆盖');

  await resetHosts();
});

test('T16 [远程主机·~/.ssh 私钥安全枚举与 identityFile 严格白名单] 过滤黑名单/软链/子目录/超大文件与跨平台非法路径（§3.2/S15）', async () => {
  await resetHosts();
  // 清空并精准构造 ~/.ssh 测试夹具
  for (const name of fs.readdirSync(srv.sshDir)) {
    fs.rmSync(path.join(srv.sshDir, name), { recursive: true, force: true });
  }

  const secretBody = 'R335_PRIVATE_KEY_SECRET_CONTENT_NEVER_ECHO_12345';
  const goodKey = createSshKeyFile(srv.home, 'id_ed25519_good', { mode: 0o600, content: `-----BEGIN OPENSSH PRIVATE KEY-----\n${secretBody}\n-----END OPENSSH PRIVATE KEY-----\n` });
  const wideKey = createSshKeyFile(srv.home, 'id_rsa_wide', { mode: 0o644 });

  // 黑名单与非法类型样本
  fs.writeFileSync(path.join(srv.sshDir, 'id_ed25519_good.pub'), 'ssh-ed25519 AAAA... dev@host\n');
  fs.writeFileSync(path.join(srv.sshDir, 'id_old.BAK'), 'backup\n');
  fs.writeFileSync(path.join(srv.sshDir, 'id_old.old'), 'old\n');
  fs.writeFileSync(path.join(srv.sshDir, 'id_tmp.tmp'), 'tmp\n');
  fs.writeFileSync(path.join(srv.sshDir, 'ssh.log'), 'log\n');
  fs.writeFileSync(path.join(srv.sshDir, 'known_hosts'), '10.0.0.1 ssh-ed25519 AAAA\n');
  fs.writeFileSync(path.join(srv.sshDir, 'known_hosts.old'), '10.0.0.1 ssh-ed25519 AAAA\n');
  fs.writeFileSync(path.join(srv.sshDir, 'authorized_keys'), 'ssh-ed25519 AAAA\n');
  fs.writeFileSync(path.join(srv.sshDir, 'config'), 'Host *\n');
  fs.writeFileSync(path.join(srv.sshDir, 'config.local'), 'Host *\n');
  fs.writeFileSync(path.join(srv.sshDir, 'environment'), 'FOO=1\n');
  fs.writeFileSync(path.join(srv.sshDir, 'rc'), 'echo hi\n');
  fs.writeFileSync(path.join(srv.sshDir, 'allowed_signers'), 'dev ssh-ed25519 AAAA\n');
  fs.writeFileSync(path.join(srv.sshDir, '.DS_Store'), 'junk\n');
  fs.writeFileSync(path.join(srv.sshDir, 'Thumbs.db'), 'junk\n');
  fs.writeFileSync(path.join(srv.sshDir, 'empty_key'), '');
  fs.writeFileSync(path.join(srv.sshDir, 'huge_key'), 'A'.repeat(65 * 1024));
  fs.mkdirSync(path.join(srv.sshDir, 'subdir'), { recursive: true });
  fs.writeFileSync(path.join(srv.sshDir, 'subdir', 'nested_key'), 'key-in-subdir\n', { mode: 0o600 });
  fs.symlinkSync(goodKey.full, path.join(srv.sshDir, 'link_key'));

  const outsideKey = path.join(srv.workDir, 'outside_key');
  fs.writeFileSync(outsideKey, 'outside-key-content\n', { mode: 0o600 });

  // 1) GET /api/remote-hosts/ssh-keys 仅返回第一层合法私钥且不读/不泄露正文
  const listRes = await srv.api('GET', '/api/remote-hosts/ssh-keys');
  assert.equal(listRes.status, 200, `GET /api/remote-hosts/ssh-keys 应返 200，实际 ${listRes.status}: ${listRes.text}`);
  assertNoStoreJson(listRes, 'GET /api/remote-hosts/ssh-keys');
  assertNoSecretWindows(listRes.text, secretBody, 'ssh-keys 响应绝不可含私钥正文');
  const names = (listRes.json?.keys || []).map((k) => k.name).sort();
  assert.deepEqual(names, ['id_ed25519_good', 'id_rsa_wide'], `仅应枚举两个合法第一层私钥，实际 ${JSON.stringify(names)}`);

  const itemGood = listRes.json.keys.find((k) => k.name === 'id_ed25519_good');
  const itemWide = listRes.json.keys.find((k) => k.name === 'id_rsa_wide');
  assert.equal(itemGood.path, '~/.ssh/id_ed25519_good');
  assert.equal(itemGood.permWarning, false);
  if (process.platform !== 'win32') {
    assert.equal(itemWide.permWarning, true, '0644 私钥应标记 permWarning: true');
  }

  // 2) 非法 identityFile 全部返 400 SSH_UNSAFE_IDENTITY_PATH 且不落盘（S15）
  const unsafePaths = [
    outsideKey,
    '~/.ssh/../work/outside_key',
    '~/.ssh/subdir/nested_key',
    '~/.ssh/link_key',
    '~/.ssh/subdir',
    '~/.ssh/empty_key',
    '~/.ssh/huge_key',
    '~/.ssh/nonexistent_key',
    '~/.ssh/id_ed25519_good.pub',
    '~/.ssh/known_hosts',
    '~/.ssh/config',
    '~/.ssh/environment',
    '~/.ssh/rc',
    '~/.ssh/allowed_signers',
    '\\\\server\\share\\id_ed25519',
    '\\\\.\\COM1',
    '~/.ssh/id_ed25519_good:ads',
    '~/.ssh/CON',
    '~/.ssh/NUL',
    '~/.ssh/id_ed25519_good.',
    '~/.ssh/id_ed25519_good ',
  ];
  for (const badPath of unsafePaths) {
    const r = await srv.api('POST', '/api/remote-hosts', {
      alias: `BadKey-${uniq()}`,
      host: '10.0.2.1',
      username: 'dev',
      authMode: 'key',
      identityFile: badPath,
    });
    assert.equal(r.status, 400, `非法 identityFile=${JSON.stringify(badPath)} 应返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.code, 'SSH_UNSAFE_IDENTITY_PATH', `identityFile=${JSON.stringify(badPath)} 应返 SSH_UNSAFE_IDENTITY_PATH，实际 ${r.json?.code}`);
  }
  const afterBad = await srv.api('GET', '/api/remote-hosts');
  assert.equal(afterBad.json?.hosts?.length, 0, '被拦截的主机配置绝不得落盘');
  assert.ok(wideKey.tildePath);
});

test('T17 [远程主机·禁存密码、未知字段、SSH 选项注入与 remoteWorkdir 白名单] 凭据/注入全拦截与合法形态放行（S14/S16）', async () => {
  await resetHosts();

  // 1) §1.5 请求体规范：415 / 413 / 400
  const ct = await httpRaw(srv.port, {
    method: 'POST',
    path: '/api/remote-hosts',
    headers: { 'Content-Type': 'text/plain' },
    body: '{"alias":"a"}',
  });
  assert.equal(ct.status, 415);
  assert.equal(ct.json?.code, 'SSH_UNSUPPORTED_MEDIA_TYPE');

  const big = await httpRaw(srv.port, {
    method: 'POST',
    path: '/api/remote-hosts',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ alias: 'a'.repeat(17_000), host: '10.0.0.1', username: 'dev', authMode: 'agent' }),
  });
  assert.equal(big.status, 413);
  assert.equal(big.json?.code, 'SSH_PAYLOAD_TOO_LARGE');

  const proto = await httpRaw(srv.port, {
    method: 'POST',
    path: '/api/remote-hosts',
    headers: { 'Content-Type': 'application/json' },
    body: '{"alias":"p","host":"10.0.0.1","username":"dev","authMode":"agent","__proto__":{"polluted":true}}',
  });
  assert.equal(proto.status, 400);
  assert.equal(proto.json?.code, 'SSH_INVALID_INPUT');

  // 2) 含明文密码/私钥内容字段 → 400 SSH_PASSWORD_NOT_ALLOWED（S14）
  for (const key of ['password', 'passphrase', 'privateKey', 'privateKeyContent', 'secret']) {
    const r = await srv.api('POST', '/api/remote-hosts', {
      alias: `NoPwd-${key}`,
      host: '10.0.3.1',
      username: 'dev',
      authMode: 'agent',
      [key]: 'super-secret-value',
    });
    assert.equal(r.status, 400, `含 ${key} 应返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.code, 'SSH_PASSWORD_NOT_ALLOWED');
  }

  // 3) 未知字段 → 400 SSH_INVALID_INPUT
  for (const key of ['options', 'extraArgs', 'proxyCommand', 'sshConfig', 'command', 'env']) {
    const r = await srv.api('POST', '/api/remote-hosts', {
      alias: `Extra-${key}`,
      host: '10.0.3.2',
      username: 'dev',
      authMode: 'agent',
      [key]: 'anything',
    });
    assert.equal(r.status, 400, `含未知字段 ${key} 应返 400`);
    assert.equal(r.json?.code, 'SSH_INVALID_INPUT');
  }

  // 4) host / username / port / hostKeyPolicy 注入与越界全拒（S14）
  const badHosts = ['-oProxyCommand=id', '-Jjump', '[2001:db8::1]', 'fe80::1%en0', 'fe80::1%25en0', 'host;id', 'host name', 'host\nid', ''];
  for (const h of badHosts) {
    const r = await srv.api('POST', '/api/remote-hosts', { alias: `H-${uniq()}`, host: h, username: 'dev', authMode: 'agent' });
    assert.equal(r.status, 400, `非法 host=${JSON.stringify(h)} 应返 400，实际 ${r.status}`);
    assert.equal(r.json?.code, 'SSH_INVALID_INPUT');
  }
  for (const u of ['-oPermitLocalCommand=yes', 'dev;id', 'dev/root', 'dev name', '']) {
    const r = await srv.api('POST', '/api/remote-hosts', { alias: `U-${uniq()}`, host: '10.0.3.3', username: u, authMode: 'agent' });
    assert.equal(r.status, 400, `非法 username=${JSON.stringify(u)} 应返 400`);
    assert.equal(r.json?.code, 'SSH_INVALID_INPUT');
  }
  for (const p of [0, -22, 65536, 22.5, '22']) {
    const r = await srv.api('POST', '/api/remote-hosts', { alias: `P-${uniq()}`, host: '10.0.3.3', port: p, username: 'dev', authMode: 'agent' });
    assert.equal(r.status, 400, `非法 port=${JSON.stringify(p)} 应返 400`);
    assert.equal(r.json?.code, 'SSH_INVALID_INPUT');
  }
  for (const pol of ['no', 'off', 'yes', 'ask']) {
    const r = await srv.api('POST', '/api/remote-hosts', { alias: `Pol-${uniq()}`, host: '10.0.3.3', username: 'dev', authMode: 'agent', hostKeyPolicy: pol });
    assert.equal(r.status, 400, `非法 hostKeyPolicy=${JSON.stringify(pol)} 应返 400`);
    assert.equal(r.json?.code, 'SSH_INVALID_INPUT');
  }

  // 5) 非法 remoteWorkdir（~otheruser / .. / . / shell 与 cmd 元字符 / 换行）→ 400 SSH_UNSAFE_WORKDIR（S16）
  const badWorkdirs = [
    '~root',
    '~admin/app',
    '~/../etc',
    '~/./app',
    '/srv/../etc',
    'relative/dir',
    '~/app; id',
    '~/$(id)',
    '~/`whoami`',
    '~/a|b',
    '~/a&b',
    '~/a>b',
    '~/a<b',
    '~/%PATH%',
    '~/a^b',
    '~/a!b',
    '~/a\\b',
    '~/a(b)',
    "~/a'b",
    '~/a"b',
    '~/line1\nline2',
  ];
  for (const wd of badWorkdirs) {
    const r = await srv.api('POST', '/api/remote-hosts', {
      alias: `WD-${uniq()}`,
      host: '10.0.3.4',
      username: 'dev',
      authMode: 'agent',
      remoteWorkdir: wd,
    });
    assert.equal(r.status, 400, `非法 remoteWorkdir=${JSON.stringify(wd)} 应返 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.code, 'SSH_UNSAFE_WORKDIR', `remoteWorkdir=${JSON.stringify(wd)} 应返 SSH_UNSAFE_WORKDIR，实际 ${r.json?.code}`);
  }

  // 6) 合法形态（~、~/workspace/app-01_v2、/srv/my app+1、裸 IPv6）放行 201
  const validCases = [
    { alias: 'Valid-Home', host: '2001:db8::2', remoteWorkdir: '~' },
    { alias: 'Valid-Sub', host: 'dev.internal.example', remoteWorkdir: '~/workspace/app-01_v2' },
    { alias: 'Valid-Abs', host: '10.0.3.10', remoteWorkdir: '/srv/my app+1@prod' },
  ];
  for (const vc of validCases) {
    const r = await srv.api('POST', '/api/remote-hosts', { ...vc, username: 'dev', authMode: 'agent' });
    assert.equal(r.status, 201, `合法配置 ${JSON.stringify(vc)} 应返 201，实际 ${r.status}: ${r.text}`);
  }
  await resetHosts();
});

test('T18 [远程主机·受控只读探测、known_hosts accept-new 与全错误码映射] 成功探测/同构 lastProbe 与 S17 精准映射', async () => {
  await resetHosts();
  try { fs.rmSync(path.join(srv.sshDir, 'known_hosts'), { force: true }); } catch { /* 忽略 */ }

  const keyOk = createSshKeyFile(srv.home, 'id_ed25519_probe_ok', { mode: 0o600 });
  const keyWide = createSshKeyFile(srv.home, 'id_ed25519_probe_wide', { mode: 0o644 });

  srv.setFakeSshState({
    default: { os: 'Linux', claudeVersion: '2.1.358', existingDirs: ['workspace/app'] },
    hosts: {
      '10.20.0.1': { fingerprint: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFP_HOST1_V1' },
      '10.20.0.2': { fingerprint: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFP_HOST2_V1', removeDirs: ['workspace/missing'] },
      '10.20.0.3': { authFailed: true },
      '10.20.0.4': { keyPermError: true },
      '10.20.0.5': { unreachable: true },
    },
  });

  // 1) accept-new 首次探测：成功、补全 PATH 检出 claude、自动写入 known_hosts、lastProbe 同构
  const c1 = await srv.api('POST', '/api/remote-hosts', {
    alias: 'Probe-OK',
    host: '10.20.0.1',
    username: 'dev',
    authMode: 'key',
    identityFile: keyOk.tildePath,
    remoteWorkdir: '~/workspace/app',
    hostKeyPolicy: 'accept-new',
  });
  assert.equal(c1.status, 201);
  const id1 = c1.json.host.id;

  // 空体无 Content-Type 探测
  const p1 = await httpRaw(srv.port, { method: 'POST', path: `/api/remote-hosts/${encodeURIComponent(id1)}/probe` });
  assert.equal(p1.status, 200, `probe 应返 200，实际 ${p1.status}: ${p1.text}`);
  assertNoStoreJson(p1, 'POST /probe');
  assert.equal(p1.json?.ok, true);
  assert.equal(p1.json?.id, id1);
  assert.equal(p1.json?.reachable, true);
  assert.ok(Number.isFinite(p1.json?.latencyMs) && p1.json.latencyMs >= 0);
  assert.equal(p1.json?.os, 'Linux');
  assert.equal(p1.json?.claude?.installed, true);
  assert.match(String(p1.json?.claude?.version || ''), /2\.1\.358/);
  assert.deepEqual(p1.json?.workdir, { configured: '~/workspace/app', status: 'ok' });
  assert.equal(p1.json?.keyPermWarning, false);
  assert.equal(p1.json?.errorCode, null);
  assert.equal(p1.json?.error, null);

  // known_hosts 须已写入 10.20.0.1 指纹
  const khText = fs.readFileSync(path.join(srv.sshDir, 'known_hosts'), 'utf8');
  assert.ok(khText.includes('10.20.0.1') && khText.includes('IFP_HOST1_V1'), 'accept-new 首次探测须写入 known_hosts');

  // GET /api/remote-hosts 的 lastProbe 须与探测结果同构
  const listAfter = await srv.api('GET', '/api/remote-hosts');
  const saved1 = listAfter.json.hosts.find((h) => h.id === id1);
  assert.equal(saved1?.lastProbe?.reachable, true);
  assert.equal(saved1?.lastProbe?.os, 'Linux');
  assert.deepEqual(saved1?.lastProbe?.workdir, p1.json.workdir);
  assert.equal(saved1?.lastProbe?.claude?.installed, true);
  assert.equal(saved1?.lastProbe?.at, p1.json.at);

  // 2) workdir.status === "missing" & keyPermWarning === true（0644）
  const cMissingDir = await srv.api('POST', '/api/remote-hosts', {
    alias: 'Probe-MissingDir',
    host: '10.20.0.2',
    username: 'dev',
    authMode: 'key',
    identityFile: keyWide.tildePath,
    remoteWorkdir: '~/workspace/missing',
    hostKeyPolicy: 'accept-new',
  });
  assert.equal(cMissingDir.status, 201);
  const pMissingDir = await srv.api('POST', `/api/remote-hosts/${encodeURIComponent(cMissingDir.json.host.id)}/probe`, {});
  assert.equal(pMissingDir.status, 200);
  assert.equal(pMissingDir.json?.reachable, true);
  assert.deepEqual(pMissingDir.json?.workdir, { configured: '~/workspace/missing', status: 'missing' });
  if (process.platform !== 'win32') {
    assert.equal(pMissingDir.json?.keyPermWarning, true);
  }

  // 3) hostKeyPolicy: "strict" 连未知主机 → SSH_HOST_KEY_UNTRUSTED（S17）
  const cStrict = await srv.api('POST', '/api/remote-hosts', {
    alias: 'Probe-Strict-Untrusted',
    host: '10.20.0.99',
    username: 'dev',
    authMode: 'agent',
    hostKeyPolicy: 'strict',
  });
  assert.equal(cStrict.status, 201);
  const pUntrusted = await srv.api('POST', `/api/remote-hosts/${encodeURIComponent(cStrict.json.host.id)}/probe`);
  assert.equal(pUntrusted.status, 200);
  assert.equal(pUntrusted.json?.reachable, false);
  assert.equal(pUntrusted.json?.errorCode, 'SSH_HOST_KEY_UNTRUSTED');

  // 4) 变更已记录主机 10.20.0.1 指纹 → accept-new 与 strict 均返 SSH_HOST_KEY_CHANGED（S17）
  srv.setFakeSshState({
    default: { os: 'Linux', claudeVersion: '2.1.358' },
    hosts: {
      '10.20.0.1': { fingerprint: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFP_HOST1_ROTATED_V2' },
      '10.20.0.3': { authFailed: true },
      '10.20.0.4': { keyPermError: true },
      '10.20.0.5': { unreachable: true },
    },
  });
  const pChanged = await srv.api('POST', `/api/remote-hosts/${encodeURIComponent(id1)}/probe`);
  assert.equal(pChanged.status, 200);
  assert.equal(pChanged.json?.reachable, false);
  assert.equal(pChanged.json?.errorCode, 'SSH_HOST_KEY_CHANGED');

  // 5) 认证失败 / 私钥权限拒 / 连接不可达 精准映射
  const errCases = [
    ['10.20.0.3', 'SSH_AUTH_FAILED'],
    ['10.20.0.4', 'SSH_KEY_PERMISSIONS'],
    ['10.20.0.5', 'SSH_UNREACHABLE'],
  ];
  for (const [hostIp, expCode] of errCases) {
    const c = await srv.api('POST', '/api/remote-hosts', {
      alias: `Err-${expCode}`,
      host: hostIp,
      username: 'dev',
      authMode: 'key',
      identityFile: keyOk.tildePath,
      hostKeyPolicy: 'accept-new',
    });
    assert.equal(c.status, 201);
    const pr = await srv.api('POST', `/api/remote-hosts/${encodeURIComponent(c.json.host.id)}/probe`);
    assert.equal(pr.status, 200);
    assert.equal(pr.json?.reachable, false);
    assert.equal(pr.json?.errorCode, expCode, `host=${hostIp} 应映射 ${expCode}，实际 ${pr.json?.errorCode}: ${pr.text}`);
  }

  // 6) 旧版 OpenSSH (<7.6) 遇 accept-new → SSH_UNSUPPORTED_HOST_KEY_POLICY（S17）
  srv.setFakeSshState({ oldOpenSSH: true, default: {} });
  const pOld = await srv.api('POST', `/api/remote-hosts/${encodeURIComponent(id1)}/probe`);
  assert.equal(pOld.status, 200);
  assert.equal(pOld.json?.reachable, false);
  assert.equal(pOld.json?.errorCode, 'SSH_UNSUPPORTED_HOST_KEY_POLICY');

  // 7) 探测请求体规范与私钥实时复检失效
  const badBody = await srv.api('POST', `/api/remote-hosts/${encodeURIComponent(id1)}/probe`, { extra: 1 });
  assert.equal(badBody.status, 400);
  assert.equal(badBody.json?.code, 'SSH_INVALID_INPUT');

  const badCt = await httpRaw(srv.port, {
    method: 'POST',
    path: `/api/remote-hosts/${encodeURIComponent(id1)}/probe`,
    headers: { 'Content-Type': 'text/plain' },
    body: '{}',
  });
  assert.equal(badCt.status, 415);
  assert.equal(badCt.json?.code, 'SSH_UNSUPPORTED_MEDIA_TYPE');

  const notFound = await srv.api('POST', '/api/remote-hosts/no-such-id/probe');
  assert.equal(notFound.status, 404);
  assert.equal(notFound.json?.code, 'SSH_HOST_NOT_FOUND');

  // 删除私钥使之失效后探测须实时复检拦截 400 SSH_UNSAFE_IDENTITY_PATH
  fs.rmSync(keyOk.full, { force: true });
  const revokedKeyProbe = await srv.api('POST', `/api/remote-hosts/${encodeURIComponent(id1)}/probe`);
  assert.equal(revokedKeyProbe.status, 400);
  assert.equal(revokedKeyProbe.json?.code, 'SSH_UNSAFE_IDENTITY_PATH');

  await resetHosts();
});

test('T19 [远程主机·探测并发限流、12 秒硬超时杀树与 ~/.ssh/config 隔离] 409/429、SSH_TIMEOUT 进程树清理与零 Match exec（S18）', async () => {
  await resetHosts();
  // 在 ~/.ssh/config 预埋 Match exec 探针（绝不可被触发）
  const markerFile = path.join(srv.runDir, 'match-exec-must-not-exist.flag');
  try { fs.rmSync(markerFile, { force: true }); } catch { /* 忽略 */ }
  fs.writeFileSync(path.join(srv.sshDir, 'config'), `Host *\n  Match exec "touch ${markerFile}"\n`, { mode: 0o600 });

  // 1) 创建 4 台主机，设 1.6s 延迟测试同机并发 409 与全局并发满 3 返 429
  srv.setFakeSshState({
    default: { os: 'Linux', delayMs: 1600 },
    hosts: {
      '10.30.0.99': { hangMs: 30_000 },
    },
  });

  const ids = [];
  for (let i = 1; i <= 4; i += 1) {
    const r = await srv.api('POST', '/api/remote-hosts', {
      alias: `Conc-${i}`,
      host: `10.30.0.${i}`,
      username: 'dev',
      authMode: 'agent',
    });
    assert.equal(r.status, 201);
    ids.push(r.json.host.id);
  }

  // 同主机并发：1 个 200，另 1 个 409 SSH_PROBE_IN_PROGRESS
  const [same1, same2] = await Promise.all([
    srv.api('POST', `/api/remote-hosts/${encodeURIComponent(ids[0])}/probe`),
    sleep(120).then(() => srv.api('POST', `/api/remote-hosts/${encodeURIComponent(ids[0])}/probe`)),
  ]);
  const sameStatuses = [same1, same2].map((x) => x.status).sort();
  assert.deepEqual(sameStatuses, [200, 409], `同主机并发应为 [200, 409]，实际 ${same1.status}/${same2.status}`);
  const conflict = [same1, same2].find((x) => x.status === 409);
  assert.equal(conflict.json?.code, 'SSH_PROBE_IN_PROGRESS');

  // 4 台不同主机同时并发：前 3 个 200，第 4 个 429 SSH_PROBE_BUSY
  const pAll = [
    srv.api('POST', `/api/remote-hosts/${encodeURIComponent(ids[0])}/probe`),
    srv.api('POST', `/api/remote-hosts/${encodeURIComponent(ids[1])}/probe`),
    srv.api('POST', `/api/remote-hosts/${encodeURIComponent(ids[2])}/probe`),
    sleep(150).then(() => srv.api('POST', `/api/remote-hosts/${encodeURIComponent(ids[3])}/probe`)),
  ];
  const resAll = await Promise.all(pAll);
  const busyRes = resAll.filter((r) => r.status === 429);
  const okRes = resAll.filter((r) => r.status === 200);
  assert.equal(okRes.length, 3, `全局并发上限 3 应放行 3 路，实际 ${okRes.length}`);
  assert.equal(busyRes.length, 1, `第 4 路并发探测应返 429，实际 ${resAll.map((r) => r.status).join(',')}`);
  assert.equal(busyRes[0].json?.code, 'SSH_PROBE_BUSY');

  // 2) 12 秒硬超时：返回 200 { reachable: false, errorCode: "SSH_TIMEOUT" } 并彻底杀灭假 ssh 进程树
  const cHang = await srv.api('POST', '/api/remote-hosts', {
    alias: 'Probe-Hang',
    host: '10.30.0.99',
    username: 'dev',
    authMode: 'agent',
  });
  assert.equal(cHang.status, 201);
  srv.clearFakeSshPids();
  const t0 = Date.now();
  const pTimeout = await httpRaw(srv.port, {
    method: 'POST',
    path: `/api/remote-hosts/${encodeURIComponent(cHang.json.host.id)}/probe`,
    timeoutMs: 22_000,
  });
  const elapsed = Date.now() - t0;
  assert.equal(pTimeout.status, 200, `超时探测应返 200，实际 ${pTimeout.status}: ${pTimeout.text}`);
  assert.equal(pTimeout.json?.reachable, false);
  assert.equal(pTimeout.json?.errorCode, 'SSH_TIMEOUT');
  assert.ok(elapsed >= 10_000 && elapsed < 18_000, `探测总超时应约 12 秒，实际 ${elapsed}ms`);
  await assertPidsExited(srv.readFakeSshPids(), 'T19 SSH_TIMEOUT 进程树');

  // 3) ~/.ssh/config Match exec 探针全程绝不被触发（S18）
  assert.equal(fs.existsSync(markerFile), false, '~/.ssh/config 预埋的 Match exec 钩子绝不可被触发');
  await resetHosts();
});

test('T20 [SSH 终端·本机托管交互终端完整生命周期] 打开/工作目录切入与缺失降级/收发/缩放/分离重连/关闭与停服清理（§4.2）', async () => {
  await resetHosts();
  srv.setFakeSshState({
    default: { os: 'Linux', existingDirs: ['workspace/app'], removeDirs: ['workspace/not-there'] },
  });

  const cOk = await srv.api('POST', '/api/remote-hosts', {
    alias: 'Term-OK',
    host: '10.40.0.1',
    username: 'dev',
    authMode: 'agent',
    remoteWorkdir: '~/workspace/app',
  });
  assert.equal(cOk.status, 201);
  const hostIdOk = cOk.json.host.id;

  const cMissingWd = await srv.api('POST', '/api/remote-hosts', {
    alias: 'Term-MissingWD',
    host: '10.40.0.2',
    username: 'dev',
    authMode: 'agent',
    remoteWorkdir: '~/workspace/not-there',
  });
  assert.equal(cMissingWd.status, 201);
  const hostIdMissingWd = cMissingWd.json.host.id;

  function drainTermOut(wsClient, termId) {
    let out = '';
    for (let i = wsClient.messages.length - 1; i >= 0; i -= 1) {
      const m = wsClient.messages[i];
      if (m.type === 'term-out' && m.id === termId) {
        wsClient.messages.splice(i, 1);
        out = String(m.data || '') + out;
      }
    }
    return out;
  }

  async function disposeTrackedTerminal(term, candidates) {
    if (!term || term.closed || !term.id || !term.generation) return;
    for (const client of candidates) {
      if (!client || client.isClosed() || client.ws.readyState !== 1) continue;
      try {
        client.send({ type: 'term-close', id: term.id, generation: term.generation });
        const ack = await client.next(
          (m) => m.id === term.id && (m.type === 'term-closed' || m.type === 'term-error'),
          2000,
        ).catch(() => null);
        if (ack?.type === 'term-closed') {
          term.closed = true;
          return;
        }
      } catch { /* 继续尝试接管清理 */ }
    }
    if (!term.resumeToken) return;
    let rescue = null;
    try {
      rescue = await openWs(srv.port);
      rescue.send({
        type: 'term-open',
        id: term.id,
        generation: term.generation,
        resumeToken: term.resumeToken,
      });
      const outcome = await rescue.next(
        (m) => m.id === term.id && (m.type === 'term-opened' || m.type === 'term-error'),
        2000,
      ).catch(() => null);
      if (outcome?.type === 'term-opened') {
        rescue.send({ type: 'term-close', id: term.id, generation: outcome.generation });
        await rescue.next((m) => m.type === 'term-closed' && m.id === term.id, 2000).catch(() => {});
        term.closed = true;
      }
    } catch { /* 兜底清理永不覆盖主异常 */ } finally {
      rescue?.close();
    }
  }

  const ws1 = await openWs(srv.port);
  let ws2 = null;
  let tid1 = null;
  let tid2 = null;
  const trackedTerms = [];
  try {
    // 1) 打开带存在 remoteWorkdir 的托管 SSH 终端
    srv.clearFakeSshPids();
    tid1 = `ssh-t20-${uniq()}`;
    ws1.send({
      type: 'term-open',
      id: tid1,
      cols: 100,
      rows: 30,
      sshHostId: hostIdOk,
      enterWorkdir: true,
    });
    const opened = await ws1.next((m) => m.type === 'term-opened' && m.id === tid1, 8000);
    const term1 = { id: tid1, generation: opened.generation, resumeToken: opened.resumeToken, closed: false };
    trackedTerms.push(term1);
    assert.equal(opened.kind, 'ssh', 'term-opened 须附带 kind: "ssh"');
    assert.equal(opened.sshHostId, hostIdOk);
    assert.ok(String(opened.sshLabel || '').includes('Term-OK'), `sshLabel 应含主机别名，实际 ${opened.sshLabel}`);
    assert.ok(opened.generation && opened.resumeToken, '应返回 generation 与 resumeToken');

    // 交互输入与输出（验证已切入 workspace/app；按对外终端协议使用 term-in / term-out）
    const marker = `R335_SSH_IO_${uniq()}`;
    ws1.send({ type: 'term-in', id: tid1, generation: opened.generation, data: `pwd; echo ${marker}\n` });
    let buf = '';
    const gotIo = await waitFor(() => {
      buf += drainTermOut(ws1, tid1);
      return buf.includes(marker) && buf.includes('workspace/app');
    }, 6000, 80);
    assert.ok(gotIo, `应在 SSH 终端输出中观测到工作目录与回显标志，实际输出: ${buf.slice(-400)}`);

    // 视口缩放
    ws1.send({ type: 'term-resize', id: tid1, generation: opened.generation, cols: 120, rows: 36 });

    // 分离并由新 WS 凭 resumeToken 重连继续收发
    ws1.send({ type: 'term-detach', id: tid1, generation: opened.generation });
    await ws1.next((m) => m.type === 'term-detached' && m.id === tid1, 5000);

    ws2 = await openWs(srv.port);
    ws2.send({ type: 'term-open', id: tid1, generation: opened.generation, resumeToken: opened.resumeToken });
    const resumed = await ws2.next((m) => m.type === 'term-opened' && m.id === tid1, 6000);
    assert.equal(resumed.generation, opened.generation);
    term1.generation = resumed.generation;
    if (resumed.resumeToken) term1.resumeToken = resumed.resumeToken;

    const marker2 = `R335_SSH_RESUMED_${uniq()}`;
    ws2.send({ type: 'term-in', id: tid1, generation: resumed.generation, data: `echo ${marker2}\n` });
    let buf2 = '';
    const gotResumed = await waitFor(() => {
      buf2 += drainTermOut(ws2, tid1);
      return buf2.includes(marker2);
    }, 6000, 80);
    assert.ok(gotResumed, `重连后应继续正常收发，实际输出: ${buf2.slice(-300)}`);

    // 显式关闭后底层假 ssh 进程退出
    const sshPids = srv.readFakeSshPids();
    ws2.send({ type: 'term-close', id: tid1, generation: resumed.generation });
    const closed1 = await ws2.next((m) => m.type === 'term-closed' && m.id === tid1, 4000).catch(() => null);
    if (closed1) term1.closed = true;
    await assertPidsExited(sshPids, 'T20 term-close 假 ssh 进程');

    // 2) remoteWorkdir 不存在时打开 enterWorkdir:true → 输出提示并保持远端默认登录 shell 存活可继续键入
    tid2 = `ssh-t20-miss-${uniq()}`;
    ws2.send({
      type: 'term-open',
      id: tid2,
      cols: 100,
      rows: 30,
      sshHostId: hostIdMissingWd,
      enterWorkdir: true,
    });
    const op2 = await ws2.next((m) => m.type === 'term-opened' && m.id === tid2, 8000);
    const term2 = { id: tid2, generation: op2.generation, resumeToken: op2.resumeToken, closed: false };
    trackedTerms.push(term2);
    assert.equal(op2.kind, 'ssh');

    const aliveMarker = `R335_STILL_ALIVE_${uniq()}`;
    await sleep(300);
    ws2.send({ type: 'term-in', id: tid2, generation: op2.generation, data: `echo ${aliveMarker}\n` });
    let bufMiss = '';
    const gotAlive = await waitFor(() => {
      bufMiss += drainTermOut(ws2, tid2);
      return bufMiss.includes(aliveMarker);
    }, 6000, 80);
    assert.ok(gotAlive, `远端目录不存在时终端不得直接退出，应保持默认 shell 可交互，实际输出: ${bufMiss.slice(-400)}`);
    ws2.send({ type: 'term-close', id: tid2, generation: op2.generation });
    const closed2 = await ws2.next((m) => m.type === 'term-closed' && m.id === tid2, 4000).catch(() => null);
    if (closed2) term2.closed = true;
  } finally {
    for (const t of trackedTerms) {
      await disposeTrackedTerminal(t, [ws2, ws1]);
    }
    ws2?.close();
    ws1.close();
  }

  // 3) 应用退出时自动清理活跃托管 SSH 进程（独立子实例）
  const exitSrv = await startIsolatedServer({ tag: 't20-exit-clean' });
  let ews = null;
  try {
    const ch = await exitSrv.api('POST', '/api/remote-hosts', {
      alias: 'Exit-Clean-SSH',
      host: '10.40.0.9',
      username: 'dev',
      authMode: 'agent',
    });
    assert.equal(ch.status, 201);
    ews = await openWs(exitSrv.port);
    exitSrv.clearFakeSshPids();
    const etid = `ssh-exit-${uniq()}`;
    ews.send({ type: 'term-open', id: etid, cols: 80, rows: 24, sshHostId: ch.json.host.id });
    await ews.next((m) => m.type === 'term-opened' && m.id === etid, 8000);
    await waitFor(() => exitSrv.readFakeSshPids().length > 0, 5000, 50);
    const livePids = exitSrv.readFakeSshPids();
    assert.ok(livePids.length > 0);
    ews.close();
    ews = null;
    await exitSrv.stop();
    await assertPidsExited(livePids, 'T20 服务退出自动回收托管 SSH 进程');
  } catch (err) {
    ews?.close();
    await exitSrv.stop().catch(() => {});
    throw err;
  }
});

test('T21 [SSH 终端·错误码边界、并发上限 4、非本机 TERM_LOCAL_ONLY 与无 SSH 503/TERM_UNAVAILABLE] （§4.2/S4/S18）', async () => {
  await resetHosts();
  const markerFile = path.join(srv.runDir, 't21-term-match-exec.flag');
  try { fs.rmSync(markerFile, { force: true }); } catch { /* 忽略 */ }
  fs.writeFileSync(path.join(srv.sshDir, 'config'), `Host *\n  Match exec "touch ${markerFile}"\n`, { mode: 0o600 });

  const keyTemp = createSshKeyFile(srv.home, 'id_t21_temp', { mode: 0o600 });
  const cValid = await srv.api('POST', '/api/remote-hosts', {
    alias: 'T21-Valid',
    host: '10.50.0.1',
    username: 'dev',
    authMode: 'agent',
  });
  assert.equal(cValid.status, 201);
  const validId = cValid.json.host.id;

  const cBadKey = await srv.api('POST', '/api/remote-hosts', {
    alias: 'T21-BadKey',
    host: '10.50.0.2',
    username: 'dev',
    authMode: 'key',
    identityFile: keyTemp.tildePath,
  });
  assert.equal(cBadKey.status, 201);
  // 建完后删除私钥以触发实时复检失效
  fs.rmSync(keyTemp.full, { force: true });

  const ws = await openWs(srv.port);
  const openedList = [];
  try {
    // 1) sshHostId 与 cwd 同传 → TERM_INVALID_INPUT
    const idMix = `ssh-mix-${uniq()}`;
    ws.send({ type: 'term-open', id: idMix, cols: 80, rows: 24, sshHostId: validId, cwd: srv.workDir });
    const errMix = await ws.next((m) => m.type === 'term-error' && m.id === idMix);
    assert.equal(errMix.code, 'TERM_INVALID_INPUT');

    // 2) 不存在的 sshHostId → TERM_NOT_FOUND
    const idNf = `ssh-nf-${uniq()}`;
    ws.send({ type: 'term-open', id: idNf, cols: 80, rows: 24, sshHostId: 'nonexistent-ssh-host-r335' });
    const errNf = await ws.next((m) => m.type === 'term-error' && m.id === idNf);
    assert.equal(errNf.code, 'TERM_NOT_FOUND');

    // 3) 私钥失效 → TERM_INVALID_INPUT
    const idBk = `ssh-bk-${uniq()}`;
    ws.send({ type: 'term-open', id: idBk, cols: 80, rows: 24, sshHostId: cBadKey.json.host.id });
    const errBk = await ws.next((m) => m.type === 'term-error' && m.id === idBk);
    assert.equal(errBk.code, 'TERM_INVALID_INPUT');

    // 4) 并发上限 4：前 4 个成功，第 5 个返 TERM_LIMIT
    for (let i = 1; i <= 4; i += 1) {
      const tid = `ssh-cap-${i}-${uniq()}`;
      ws.send({ type: 'term-open', id: tid, cols: 80, rows: 24, sshHostId: validId });
      const op = await ws.next((m) => m.type === 'term-opened' && m.id === tid, 8000);
      assert.equal(op.kind, 'ssh');
      openedList.push(op);
    }
    const id5 = `ssh-cap-5-${uniq()}`;
    ws.send({ type: 'term-open', id: id5, cols: 80, rows: 24, sshHostId: validId });
    const err5 = await ws.next((m) => m.type === 'term-error' && m.id === id5, 6000);
    assert.equal(err5.code, 'TERM_LIMIT');

    assert.equal(fs.existsSync(markerFile), false, '托管 SSH 终端绝不可触发 ~/.ssh/config Match exec');
  } finally {
    for (const op of openedList) {
      ws.send({ type: 'term-close', id: op.id, generation: op.generation });
    }
    await sleep(250);
    ws.close();
  }

  // 5) 非本机隧道客户端发 term-open（带 sshHostId）→ TERM_LOCAL_ONLY（S4）
  const pwd = await setStrongTunnelPassword(srv, 'R335!TermGate#2026');
  srv.setFakeCfState({ mode: 'quick-ok', slug: 'r335-t21-term' });
  const started = await srv.api('POST', '/api/tunnel/start', { mode: 'quick' });
  assert.equal(started.status, 200);
  const host = started.json.status.hostname;
  const lg = await tunnelLogin(srv.port, host, pwd, { cfIp: '203.0.113.211' });
  assert.equal(lg.status, 200);
  const remoteWs = await openWs(srv.port, { headers: tunnelHeaders(host, { cfIp: '203.0.113.211', cookie: lg.cookie.pair }) });
  try {
    const rid = `ssh-remote-${uniq()}`;
    remoteWs.send({ type: 'term-open', id: rid, cols: 80, rows: 24, sshHostId: validId });
    const rErr = await remoteWs.next((m) => m.type === 'term-error' && m.id === rid);
    assert.equal(rErr.code, 'TERM_LOCAL_ONLY');
  } finally {
    remoteWs.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }

  // 6) 缺失 SSH 二进制隔离实例：若 sshBinary.available === false 必返 503 SSH_BINARY_MISSING 与 TERM_UNAVAILABLE
  const noSshSrv = await startIsolatedServer({ tag: 't21-nossh', omitSsh: true });
  try {
    const st = await noSshSrv.api('GET', '/api/remote-hosts');
    assert.equal(st.status, 200);
    if (st.json?.sshBinary?.available === false) {
      assert.equal(st.json.sshBinary.source, null);
      const ch = await noSshSrv.api('POST', '/api/remote-hosts', {
        alias: 'NoSsh-Host',
        host: '10.50.0.9',
        username: 'dev',
        authMode: 'agent',
      });
      assert.equal(ch.status, 201);
      const pr = await noSshSrv.api('POST', `/api/remote-hosts/${encodeURIComponent(ch.json.host.id)}/probe`);
      assert.equal(pr.status, 503);
      assert.equal(pr.json?.code, 'SSH_BINARY_MISSING');

      const nws = await openWs(noSshSrv.port);
      try {
        const tid = `ssh-unavail-${uniq()}`;
        nws.send({ type: 'term-open', id: tid, cols: 80, rows: 24, sshHostId: ch.json.host.id });
        const te = await nws.next((m) => m.type === 'term-error' && m.id === tid);
        assert.equal(te.code, 'TERM_UNAVAILABLE');
      } finally {
        nws.close();
      }
    }
  } finally {
    await noSshSrv.stop();
  }
});
