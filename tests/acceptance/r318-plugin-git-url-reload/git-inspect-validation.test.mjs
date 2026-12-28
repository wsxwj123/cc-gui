// r318-plugin-git-url-reload 黑盒验收测试 · 组 1：Git URL 预检规范化、白名单、注入防护、SSRF/双栈 DNS 与确认闭合
// 覆盖接口文档行为清单 1–6 及对应错误契约（纯 HTTP 校验，零外部 CLI 副作用，双平台无跳过全覆盖）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  createIsolatedServer as _createIsolatedServer,
} from './helpers/harness.mjs';

const createIsolatedServer = (tag, opts = {}) => _createIsolatedServer(tag, {
  portRange: [6771, 6779],
  pluginCliOnly: true,
  ...opts,
});

const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/;

function assertErrorContract(res, expectedStatus, expectedCode, label) {
  assert.equal(res.status, expectedStatus, `${label}: 期望 HTTP ${expectedStatus}，实得 ${res.status} body=${res.text}`);
  assert.equal(res.body?.code, expectedCode, `${label}: 期望 code=${expectedCode}，实得 ${res.text}`);
  assert.equal(typeof res.body?.error, 'string', `${label}: error 应为字符串，实得 ${res.text}`);
  assert.ok(res.body.error.trim().length > 0, `${label}: error 不能为空字符串`);
  assert.equal(ANSI_RE.test(res.body.error), false, `${label}: error 不得含 ANSI 转义序列`);
}

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = `${dir}/${ent.name}`;
    if (ent.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

test('T01 [正常主路径·行为1] POST /api/plugins/git/inspect：合法 https:// 与 git@ 规范化（补 .git、小写主机、去尾 /、去 :443、保留非默认端口与 #ref）且零副作用', async () => {
  const inst = await createIsolatedServer('t01');
  try {
    const beforeFiles = listFilesRecursive(inst.pluginsDir);
    const sha40 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

    const cases = [
      {
        input: 'https://GitHub.com/Owner/My-Plugin/',
        expect: {
          protocol: 'https',
          host: 'github.com',
          repoPath: 'Owner/My-Plugin.git',
          normalizedUrl: 'https://github.com/Owner/My-Plugin.git',
          ref: null,
          canonicalSpec: 'https://github.com/Owner/My-Plugin.git',
          fakeIpDetected: false,
        },
      },
      {
        input: 'https://Codeberg.ORG:443/team/plugins#v1.2.3',
        expect: {
          protocol: 'https',
          host: 'codeberg.org',
          repoPath: 'team/plugins.git',
          normalizedUrl: 'https://codeberg.org/team/plugins.git',
          ref: 'v1.2.3',
          canonicalSpec: 'https://codeberg.org/team/plugins.git#v1.2.3',
          fakeIpDetected: false,
        },
      },
      {
        input: `https://Git.Example.com:8443/grp/sub/repo.git#${sha40}`,
        expect: {
          protocol: 'https',
          host: 'git.example.com',
          repoPath: 'grp/sub/repo.git',
          normalizedUrl: 'https://git.example.com:8443/grp/sub/repo.git',
          ref: sha40,
          canonicalSpec: `https://git.example.com:8443/grp/sub/repo.git#${sha40}`,
          fakeIpDetected: false,
        },
      },
      {
        input: 'git@GitHub.com:owner/private-plugin.git#main',
        expect: {
          protocolAnyOf: ['ssh', 'git', 'scp'],
          host: 'github.com',
          repoPath: 'owner/private-plugin.git',
          normalizedUrl: 'git@github.com:owner/private-plugin.git',
          ref: 'main',
          canonicalSpec: 'git@github.com:owner/private-plugin.git#main',
          fakeIpDetected: false,
        },
      },
    ];

    for (const c of cases) {
      const res = await inst.api('POST', '/api/plugins/git/inspect', { url: c.input });
      assert.equal(res.status, 200, `inspect(${c.input}) 应返回 200，实得 ${res.status} ${res.text}`);
      assert.equal(res.body?.ok, true, `inspect(${c.input}) ok 应为 true: ${res.text}`);
      if (c.expect.protocol) {
        assert.equal(res.body.protocol, c.expect.protocol, `protocol: ${c.input}`);
      } else {
        assert.ok(c.expect.protocolAnyOf.includes(res.body.protocol), `git@ protocol 应合理，实得 ${res.body.protocol}`);
      }
      assert.equal(res.body.host, c.expect.host, `host: ${c.input}`);
      assert.equal(res.body.repoPath, c.expect.repoPath, `repoPath: ${c.input}`);
      assert.equal(res.body.normalizedUrl, c.expect.normalizedUrl, `normalizedUrl: ${c.input}`);
      assert.equal(res.body.ref, c.expect.ref, `ref: ${c.input}`);
      assert.equal(res.body.canonicalSpec, c.expect.canonicalSpec, `canonicalSpec: ${c.input}`);
      assert.equal(res.body.fakeIpDetected, c.expect.fakeIpDetected, `fakeIpDetected: ${c.input}`);
    }

    assert.deepEqual(inst.readCliLogs(), [], 'inspect 为纯校验无副作用，绝不得启动外部 CLI');
    assert.deepEqual(listFilesRecursive(inst.pluginsDir), beforeFiles, 'inspect 绝不得写入或修改任何插件配置目录文件');
  } finally {
    await inst.stop();
  }
});

test('T02 [参数与协议白名单·行为2] 非字符串、空/超长、非法协议、本地路径、格式边界与非主机方括号一律返回 400 INVALID_GIT_URL（inspect + install-git）', async () => {
  const inst = await createIsolatedServer('t02');
  try {
    const nonStrings = [null, undefined, 12345, true, false, ['https://github.com/a/b.git'], { url: 'https://github.com/a/b.git' }];
    for (const bad of nonStrings) {
      const r1 = await inst.api('POST', '/api/plugins/git/inspect', { url: bad });
      assertErrorContract(r1, 400, 'INVALID_GIT_URL', `inspect 非字符串 ${JSON.stringify(bad)}`);
      const r2 = await inst.api('POST', '/api/plugins/install-git', { url: bad, confirmedSpec: 'https://github.com/a/b.git' });
      assertErrorContract(r2, 400, 'INVALID_GIT_URL', `install-git 非字符串 ${JSON.stringify(bad)}`);
    }

    const tooLong = `https://github.com/owner/${'a'.repeat(500)}.git`;
    const invalidUrls = [
      '',
      '   ',
      tooLong,
      'file:///tmp/plugin-repo',
      '/etc/passwd',
      './local-plugin',
      '../parent-plugin',
      '~/my-plugin',
      'C:\\plugins\\repo',
      '\\\\filesrv\\share\\plugin',
      'http://github.com/a/b.git',
      'ssh://git@github.com/a/b.git',
      'git://github.com/a/b.git',
      'ftp://github.com/a/b.git',
      'ftps://github.com/a/b.git',
      'data:text/plain,hello',
      'javascript:alert(1)',
      'ext::sh -c id',
      'fd::3',
      'https://example.com/a/marketplace.json',
      'https://example.com/a/marketplace.JSON',
      'https://github.com/a/b.git#main.lock',
      'https://github.com/a/b.git#main.LOCK',
      'https://测试.example.com/a/b.git',
      'https://github.com:0/a/b.git',
      'https://github.com:0443/a/b.git',
      'https://github.com:65536/a/b.git',
      'https://github.com./a/b.git',
      'https://repo.12345/a/b.git',
      'https://github.com/onlyone',
      'https://github.com/a/./b.git',
      'https://github.com/a/../b.git',
      'https://github.com/a/[b].git',
      'https://github.com/a/b.git#[ref]',
      'git@[::1]:a/b.git',
      `https://github.com/a/b.git#${'r'.repeat(129)}`,
    ];

    for (const u of invalidUrls) {
      const r1 = await inst.api('POST', '/api/plugins/git/inspect', { url: u });
      assertErrorContract(r1, 400, 'INVALID_GIT_URL', `inspect(${JSON.stringify(u).slice(0, 60)})`);
    }

    // install-git 入口同步复核代表性非法向量
    for (const u of ['file:///tmp/p', 'http://github.com/a/b.git', 'ext::sh -c id', 'https://github.com:0/a/b.git', 'https://example.com/a/marketplace.JSON']) {
      const r2 = await inst.api('POST', '/api/plugins/install-git', { url: u, confirmedSpec: u });
      assertErrorContract(r2, 400, 'INVALID_GIT_URL', `install-git(${u})`);
    }

    assert.deepEqual(inst.readCliLogs(), [], '所有非法 URL 拦截不得启动任何外部 CLI');
  } finally {
    await inst.stop();
  }
});

test('T03 [凭据与注入防护·行为3] 明文凭据（EMBEDDED_CREDENTIALS 且零回显）、查询串、选项注入、元字符与非法 #ref 全拦截', async () => {
  const inst = await createIsolatedServer('t03');
  try {
    const credCases = [
      { url: 'https://user:SuperSecretPass99@github.com/a/b.git', secret: 'SuperSecretPass99' },
      { url: 'https://ghp_SecretTokenXYZ123@github.com/a/b.git', secret: 'ghp_SecretTokenXYZ123' },
    ];
    for (const c of credCases) {
      const r1 = await inst.api('POST', '/api/plugins/git/inspect', { url: c.url });
      assertErrorContract(r1, 400, 'EMBEDDED_CREDENTIALS', `inspect 凭据 ${c.url}`);
      assert.equal(r1.text.includes(c.secret), false, `inspect 响应绝不得回显明文凭据: ${r1.text}`);

      const r2 = await inst.api('POST', '/api/plugins/install-git', { url: c.url, confirmedSpec: c.url });
      assertErrorContract(r2, 400, 'EMBEDDED_CREDENTIALS', `install-git 凭据 ${c.url}`);
      assert.equal(r2.text.includes(c.secret), false, `install-git 响应绝不得回显明文凭据: ${r2.text}`);
    }

    const injectionCases = [
      { url: 'https://github.com/a/b.git?token=LeakQuerySecret88', secret: 'LeakQuerySecret88' },
      { url: '-evil' },
      { url: 'https://-evil.com/a/b.git' },
      { url: 'https://github.com/-owner/repo.git' },
      { url: 'git@-oProxyCommand=id:a/b.git' },
      { url: 'https://github.com/a/b.git#--upload-pack=evil' },
      { url: 'https://github.com/a/b.git#a..b' },
      { url: 'https://github.com/a/b.git#a@{0}' },
      { url: 'https://github.com/a/b.git#a//b' },
      { url: 'https://github.com/a/b.git#main.' },
      { url: 'https://github.com/a/b.git#main/' },
      { url: 'https://github.com/a/b.git#main%PATH%' },
      { url: 'https://github.com/a/b.git#main\nid' },
      { url: 'https://github.com/a/b.git#main\rid' },
      { url: 'https://github.com/a/b.git#main;id' },
      { url: 'https://github.com/a/b.git#main|id' },
      { url: 'https://github.com/a/b.git#main&id' },
      { url: 'https://github.com/a/b.git#main$(id)' },
      { url: 'https://github.com/a/b.git#main`id`' },
      { url: 'https://github.com/a/b\u200b.git' },
      { url: 'https://github.com/a/b repo.git' },
    ];

    for (const c of injectionCases) {
      const r1 = await inst.api('POST', '/api/plugins/git/inspect', { url: c.url });
      assertErrorContract(r1, 400, 'INVALID_GIT_URL', `inspect 注入 ${JSON.stringify(c.url)}`);
      if (c.secret) {
        assert.equal(r1.text.includes(c.secret), false, `查询串机密不得回显: ${r1.text}`);
      }
    }

    const rIns = await inst.api('POST', '/api/plugins/install-git', {
      url: 'git@-oProxyCommand=id:a/b.git',
      confirmedSpec: 'git@-oProxyCommand=id:a/b.git',
    });
    assertErrorContract(rIns, 400, 'INVALID_GIT_URL', 'install-git 选项注入');
    assert.deepEqual(inst.readCliLogs(), [], '凭据与注入拦截绝不得启动任何外部 CLI');
  } finally {
    await inst.stop();
  }
});

test('T04 [SSRF 字面地址与保留主机·行为4] 受限 IPv4/IPv6、数值/八进制/十六进制/短写变体与保留主机名（含尾随 .）精确返回 400 BLOCKED_HOST；公网标准 IPv4 放行', async () => {
  const inst = await createIsolatedServer('t04');
  try {
    const blockedUrls = [
      // IPv4 受限段及数值/八进制/十六进制/短写变体
      'https://127.0.0.1/a/b.git',
      'https://127.1/a/b.git',
      'https://0177.0.0.1/a/b.git',
      'https://0127.0.0.1/a/b.git',
      'https://010.0.0.1/a/b.git',
      'https://0x7f000001/a/b.git',
      'https://2130706433/a/b.git',
      'https://0.0.0.1/a/b.git',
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
      // IPv6 受限段及内嵌受限/198.18 IPv4
      'https://[::]/a/b.git',
      'https://[::1]/a/b.git',
      'https://[::127.0.0.1]/a/b.git',
      'https://[::ffff:127.0.0.1]/a/b.git',
      'https://[::ffff:169.254.169.254]/a/b.git',
      'https://[::ffff:a9fe:a9fe]/a/b.git',
      'https://[::ffff:198.18.0.1]/a/b.git',
      'https://[fe80::1]/a/b.git',
      'https://[fe81::1]/a/b.git',
      'https://[febf::1]/a/b.git',
      'https://[fd00::1]/a/b.git',
      'https://[fc00::1]/a/b.git',
      'https://[fec0::1]/a/b.git',
      'https://[ff02::1]/a/b.git',
      'https://[100::1]/a/b.git',
      'https://[64:ff9b::169.254.169.254]/a/b.git',
      'https://[64:ff9b:1::1]/a/b.git',
      'https://[2001::1]/a/b.git',
      'https://[2001:db8::1]/a/b.git',
      'https://[2002:7f00:1::]/a/b.git',
      // 保留与云元数据主机名（含尾随 .）
      'https://localhost/a/b.git',
      'https://localhost./a/b.git',
      'https://sub.localhost/a/b.git',
      'https://dev.local/a/b.git',
      'https://metadata/a/b.git',
      'https://metadata.goog/a/b.git',
      'https://metadata.google.internal/a/b.git',
      'https://metadata.google.internal./a/b.git',
      'https://instance-data/a/b.git',
      'https://nas.lan/a/b.git',
      'https://gw.home.arpa/a/b.git',
      // git@ 形态
      'git@127.0.0.1:a/b.git',
      'git@0177.0.0.1:a/b.git',
      'git@0127.0.0.1:a/b.git',
      'git@2130706433:a/b.git',
      'git@198.18.0.1:a/b.git',
      'git@localhost:a/b.git',
      'git@host.internal:a/b.git',
    ];

    for (const u of blockedUrls) {
      const res = await inst.api('POST', '/api/plugins/git/inspect', { url: u });
      assertErrorContract(res, 400, 'BLOCKED_HOST', `SSRF inspect(${u})`);
    }

    // 非受限段的非规范数值 IPv4 返 INVALID_GIT_URL
    for (const nonCanon of ['https://01.1.1.1/a/b.git', 'https://1.2/a/b.git']) {
      const res = await inst.api('POST', '/api/plugins/git/inspect', { url: nonCanon });
      assertErrorContract(res, 400, 'INVALID_GIT_URL', `非规范公网数值 IPv4(${nonCanon})`);
    }

    // 标准点分十进制公网 IPv4 放行
    const pubIp = await inst.api('POST', '/api/plugins/git/inspect', { url: 'https://93.184.216.34/owner/repo' });
    assert.equal(pubIp.status, 200, `标准公网 IPv4 应放行 200，实得 ${pubIp.status} ${pubIp.text}`);
    assert.equal(pubIp.body?.ok, true);
    assert.equal(pubIp.body?.normalizedUrl, 'https://93.184.216.34/owner/repo.git');
    assert.equal(pubIp.body?.fakeIpDetected, false);

    assert.deepEqual(inst.readCliLogs(), [], 'SSRF 校验全程不得启动外部 CLI');
  } finally {
    await inst.stop();
  }
});

test('T05 [双栈 DNS 校验·行为5] 公网双栈放行、全量 198.18.0.0/15 标 fakeIpDetected=true、混杂受限段返 BLOCKED_HOST、解析失败闭合返 DNS_FAILED', async () => {
  const inst = await createIsolatedServer('t05');
  try {
    // 1. 常规公网双栈（A 公网 + AAAA 公网）
    const pubDual = await inst.api('POST', '/api/plugins/git/inspect', { url: 'https://public-dual.test.example/org/plug' });
    assert.equal(pubDual.status, 200, `公网双栈应 200: ${pubDual.text}`);
    assert.equal(pubDual.body?.ok, true);
    assert.equal(pubDual.body?.fakeIpDetected, false);

    // 2. 全量解析记录均为 IPv4 198.18.0.0/15（无受限 IPv6/其他私网）→ 200 且 fakeIpDetected: true
    const fakeIp = await inst.api('POST', '/api/plugins/git/inspect', { url: 'https://fakeip-only.test.example/org/plug#v2' });
    assert.equal(fakeIp.status, 200, `全量 198.18.0.0/15 代理虚拟 IP 应放行 200: ${fakeIp.text}`);
    assert.equal(fakeIp.body?.ok, true);
    assert.equal(fakeIp.body?.fakeIpDetected, true, `全量 198.18 应标记 fakeIpDetected=true: ${fakeIp.text}`);
    assert.equal(fakeIp.body?.canonicalSpec, 'https://fakeip-only.test.example/org/plug.git#v2');

    // 3. 混杂受限记录一律 400 BLOCKED_HOST
    const mixedHosts = [
      'https://mixed-aaaa-priv.test.example/org/plug.git',
      'https://mixed-fakeip-aaaa-priv.test.example/org/plug.git',
      'https://mixed-fakeip-v4-priv.test.example/org/plug.git',
      'https://mixed-pub-v4-priv.test.example/org/plug.git',
    ];
    for (const u of mixedHosts) {
      const r = await inst.api('POST', '/api/plugins/git/inspect', { url: u });
      assertErrorContract(r, 400, 'BLOCKED_HOST', `混杂受限 DNS(${u})`);
    }

    // 4. DNS 无法解析（含虚构 SSH 别名）一律 400 DNS_FAILED（失败闭合）
    for (const u of ['https://nxdomain.test.invalid/org/plug.git', 'git@my-fake-ssh-alias:org/plug.git']) {
      const r = await inst.api('POST', '/api/plugins/git/inspect', { url: u });
      assertErrorContract(r, 400, 'DNS_FAILED', `DNS 无法解析(${u})`);
    }

    assert.deepEqual(inst.readCliLogs(), [], 'DNS 预检绝不得启动外部 CLI');
  } finally {
    await inst.stop();
  }
});

test('T06 [强制确认闭合与二次实时校验·行为6] install-git 缺/错 confirmedSpec 返 CONFIRM_MISMATCH、非法 pluginName 返 INVALID_PLUGIN_NAME、DNS 重绑定实时拦 BLOCKED_HOST', async () => {
  const inst = await createIsolatedServer('t06');
  try {
    const rawUrl = 'https://rebind.test.example/team/plugin/';
    const insp = await inst.api('POST', '/api/plugins/git/inspect', { url: rawUrl });
    assert.equal(insp.status, 200, insp.text);
    const spec = insp.body.canonicalSpec;
    assert.equal(spec, 'https://rebind.test.example/team/plugin.git');

    // 1. 缺 confirmedSpec / 空串 / 非字符串 / 与 canonicalSpec 不一致 → 400 CONFIRM_MISMATCH
    const badConfirms = [
      { url: rawUrl },
      { url: rawUrl, confirmedSpec: '' },
      { url: rawUrl, confirmedSpec: '   ' },
      { url: rawUrl, confirmedSpec: 123 },
      { url: rawUrl, confirmedSpec: 'https://rebind.test.example/team/plugin' },
      { url: rawUrl, confirmedSpec: 'https://rebind.test.example/team/plugin.git#main' },
      { url: rawUrl, confirmedSpec: 'https://REBIND.test.example/team/plugin.git' },
    ];
    for (const body of badConfirms) {
      const r = await inst.api('POST', '/api/plugins/install-git', body);
      assertErrorContract(r, 400, 'CONFIRM_MISMATCH', `confirmedSpec 校验 ${JSON.stringify(body)}`);
    }

    // 2. 非法 pluginName → 400 INVALID_PLUGIN_NAME
    const badNames = [
      '-evil',
      '--help',
      'foo@bar',
      '../escape',
      'a/b',
      'a\\b',
      'bad name',
      '.leading-dot',
      'p'.repeat(129),
      123,
    ];
    for (const pluginName of badNames) {
      const r = await inst.api('POST', '/api/plugins/install-git', { url: rawUrl, confirmedSpec: spec, pluginName });
      assertErrorContract(r, 400, 'INVALID_PLUGIN_NAME', `非法 pluginName=${JSON.stringify(pluginName)}`);
    }

    // 3. 二次实时 DNS 校验：预检公网通过后发生 DNS 重绑定至 127.0.0.1 → install-git 实时拦 400 BLOCKED_HOST
    inst.patchDnsHost('rebind.test.example', { ipv4: ['127.0.0.1'], ipv6: [] });
    const rebound = await inst.api('POST', '/api/plugins/install-git', { url: rawUrl, confirmedSpec: spec });
    assertErrorContract(rebound, 400, 'BLOCKED_HOST', 'install-git DNS 重绑定实时拦截');

    assert.deepEqual(inst.readCliLogs(), [], '确认闭合、参数校验与 DNS 重绑定拦截均不得执行任何外部 CLI');
  } finally {
    await inst.stop();
  }
});
