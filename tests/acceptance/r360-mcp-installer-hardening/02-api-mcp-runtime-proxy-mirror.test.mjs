// r360-mcp-installer-hardening 纯黑盒验收 · 随包运行期兜底、代理透传/脱敏/探测与国内镜像回退（T05, T16–T20）
// 严格通过隔离后端 HTTP 接口、外部环境变量与本地回环桩测试，零内部模块导入。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  HOST_TARGET,
  IS_WIN,
  STDIO_MCP_SCRIPT,
  cloneNodeBinary,
  isPortFree,
  makeTempDir,
  rmDirSafe,
  sha256Hex,
  startBinaryTcpServer,
  startIsolatedServer,
  startLocalHttpProxy,
  startLocalHttpStub,
  startPlainWebServer,
  writeJson,
  writeToolShim,
} from './helpers/r360-harness.mjs';

const DOMESTIC_MIRROR_RE = /(npmmirror\.com|taobao\.org|mirrors\.cloud\.tencent\.com|mirrors\.huaweicloud\.com|mirrors\.aliyun\.com|pypi\.tuna\.tsinghua\.edu\.cn|mirrors\.ustc\.edu\.cn|mirrors\.bfsu\.edu\.cn|mirror\.sjtu\.edu\.cn)/i;

function readObserveLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean);
}

test('T05 [行为5·损坏旧随包不遮蔽系统npx且保留随包uvx兜底] 系统健康npx优先接管且随包uvx兜底，ping与preview-tools双通', async (t) => {
  if (IS_WIN) {
    t.skip('行为 5 损坏旧 POSIX 解引用 bin/npx 测试在 macOS/Linux 上运行');
    return;
  }
  const tmp = makeTempDir('t05');
  let srv;
  try {
    // 构造隔离随包运行时目录：真实 cloned node、故意解引用损坏的 bin/npx、完好可运行 MCP 的 bin/uvx
    const bundledRoot = path.join(tmp, 'bundled-runtime');
    const bundledBin = path.join(bundledRoot, 'bin');
    fs.mkdirSync(bundledBin, { recursive: true });

    const bundledNode = cloneNodeBinary(path.join(bundledBin, 'node'));
    const brokenNpxContent = Buffer.from('#!/usr/bin/env node\nconst cli = require("../lib/cli.js");\ncli(process);\n', 'utf8');
    fs.writeFileSync(path.join(bundledBin, 'npx'), brokenNpxContent, { mode: 0o755 });
    const npmStubContent = Buffer.from('#!/bin/sh\necho "10.9.2"\n', 'utf8');
    fs.writeFileSync(path.join(bundledBin, 'npm'), npmStubContent, { mode: 0o755 });
    const uvStubContent = Buffer.from('#!/bin/sh\necho "uv 0.6.10"\n', 'utf8');
    fs.writeFileSync(path.join(bundledBin, 'uv'), uvStubContent, { mode: 0o755 });
    const uvxShimPath = writeToolShim(bundledBin, 'uvx', STDIO_MCP_SCRIPT, {
      R360_TOOL_KIND: 'uvx',
      R360_SERVER_NAME: 'r360-bundled-uvx-srv',
      R360_TOOL_NAME: 'r360_bundled_uvx_tool',
      R360_TOOL_DESC: 'Served by bundled uvx fallback',
    });
    const rgStubContent = Buffer.from('#!/bin/sh\necho "rg 14.1.1"\n', 'utf8');
    fs.writeFileSync(path.join(bundledBin, 'rg'), rgStubContent, { mode: 0o755 });
    const cfStubContent = Buffer.from('#!/bin/sh\necho "cloudflared 2026.2.1"\n', 'utf8');
    fs.writeFileSync(path.join(bundledBin, 'cloudflared'), cfStubContent, { mode: 0o755 });

    const manifestFiles = ['node', 'npm', 'npx', 'uv', 'uvx', 'rg', 'cloudflared'].map((name) => {
      const p = path.join(bundledBin, name);
      const buf = fs.readFileSync(p);
      return { path: `bin/${name}`, size: buf.length, sha256: sha256Hex(buf), executable: true };
    });
    writeJson(path.join(bundledRoot, 'manifest.json'), {
      schemaVersion: 1,
      target: HOST_TARGET,
      generatedAt: new Date().toISOString(),
      signatureMode: 'none',
      tools: {
        node: { version: '22.14.0', license: 'MIT', emulated: false, entry: 'bin/node' },
        uv: { version: '0.6.10', license: 'MIT', emulated: false, entry: 'bin/uv' },
        rg: { version: '14.1.1', license: 'MIT', emulated: false, entry: 'bin/rg' },
        cloudflared: { version: '2026.2.1', license: 'Apache-2.0', emulated: false, entry: 'bin/cloudflared' },
      },
      files: manifestFiles,
    });
    assert.ok(fs.existsSync(uvxShimPath));

    // 系统 PATH 仅提供健康 npx，严格不含 uv / uvx
    const sysBin = path.join(tmp, 'sys-bin');
    writeToolShim(sysBin, 'npx', STDIO_MCP_SCRIPT, {
      R360_TOOL_KIND: 'npx',
      R360_SERVER_NAME: 'r360-sys-npx-srv',
      R360_TOOL_NAME: 'r360_system_npx_tool',
      R360_TOOL_DESC: 'Served by healthy system npx',
    });

    srv = await startIsolatedServer({
      tag: 't05',
      nodeExecPath: bundledNode,
      extraPathDirs: [sysBin],
      includeSystemPath: false,
      isolateNetwork: true,
      hideHostUv: true,
      mockEmptyScutil: true,
    });

    // 通过对外 POST /api/mcp 分别添加 npx 型与 uvx 型 MCP
    const addNpx = await srv.api('POST', '/api/mcp', {
      name: 't05-npx-mcp',
      scope: 'user',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'r360-npx-demo'],
    });
    assert.equal(addNpx.status, 200, `添加 npx MCP 须返 200: ${addNpx.text}`);

    const addUvx = await srv.api('POST', '/api/mcp', {
      name: 't05-uvx-mcp',
      scope: 'user',
      transport: 'stdio',
      command: 'uvx',
      args: ['r360-uvx-demo'],
    });
    assert.equal(addUvx.status, 200, `添加 uvx MCP 须返 200: ${addUvx.text}`);

    // ping 两者均须 200 且 status === "ok"
    const pingNpx = await srv.api('GET', '/api/mcp/t05-npx-mcp/ping');
    assert.equal(pingNpx.status, 200, `npx ping 须返 200: ${pingNpx.text}`);
    assert.equal(pingNpx.json?.status, 'ok', `系统健康 npx 须接管而非被损坏随包遮蔽: ${pingNpx.text}`);
    assert.equal(pingNpx.json?.needsAuth, false);
    assert.equal(pingNpx.json?.viaMirror, false);

    const pingUvx = await srv.api('GET', '/api/mcp/t05-uvx-mcp/ping');
    assert.equal(pingUvx.status, 200, `uvx ping 须返 200: ${pingUvx.text}`);
    assert.equal(pingUvx.json?.status, 'ok', `系统无 uvx 时须由随包 bin/uvx 兜底连通: ${pingUvx.text}`);
    assert.equal(pingUvx.json?.needsAuth, false);
    assert.equal(pingUvx.json?.viaMirror, false);

    // preview-tools 两者均须成功返回对应工具清单
    const prevNpx = await srv.api('POST', '/api/mcp/preview-tools', {
      command: 'npx',
      args: ['-y', 'r360-npx-demo'],
    });
    assert.equal(prevNpx.status, 200, `npx preview-tools 须返 200: ${prevNpx.text}`);
    assert.ok(Array.isArray(prevNpx.json?.tools), `npx preview-tools 须返回 tools 数组: ${prevNpx.text}`);
    assert.ok(prevNpx.json.tools.some((tool) => tool.name === 'r360_system_npx_tool'), `应命中系统 npx 工具: ${prevNpx.text}`);
    assert.equal(prevNpx.json?.viaMirror, false);

    const prevUvx = await srv.api('POST', '/api/mcp/preview-tools', {
      command: 'uvx',
      args: ['r360-uvx-demo'],
    });
    assert.equal(prevUvx.status, 200, `uvx preview-tools 须返 200: ${prevUvx.text}`);
    assert.ok(Array.isArray(prevUvx.json?.tools), `uvx preview-tools 须返回 tools 数组: ${prevUvx.text}`);
    assert.ok(prevUvx.json.tools.some((tool) => tool.name === 'r360_bundled_uvx_tool'), `应命中随包 uvx 工具: ${prevUvx.text}`);
    assert.equal(prevUvx.json?.viaMirror, false);
  } finally {
    if (srv) await srv.stop();
    rmDirSafe(tmp);
  }
});

test('T16 [行为16·代理清理与凭据精准脱敏] 剔除死回环代理、遮罩含凭据proxyUsed与报错文本、普通无凭据代理原样输出', async () => {
  const tmp = makeTempDir('t16');
  let aliveProxy;
  let srvCred;
  let srvPlain;
  try {
    aliveProxy = await startLocalHttpProxy({ port: 0 });
    const observeCred = path.join(tmp, 'obs-cred.jsonl');
    const observePlain = path.join(tmp, 'obs-plain.jsonl');

    // 场景 A：不可达回环 HTTP_PROXY/ALL_PROXY + 带凭据存活 HTTPS_PROXY
    const credProxyUrl = `http://tok_user:secret%21pass@127.0.0.1:${aliveProxy.port}`;
    srvCred = await startIsolatedServer({
      tag: 't16-cred',
      isolateNetwork: true,
      sandboxAllowPorts: [aliveProxy.port],
      mockEmptyScutil: true,
      extraEnv: {
        HTTP_PROXY: 'http://127.0.0.1:9',
        ALL_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: credProxyUrl,
      },
    });

    const addEcho = await srvCred.api('POST', '/api/mcp', {
      name: 't16-echo-err',
      scope: 'user',
      transport: 'stdio',
      command: process.execPath,
      args: [STDIO_MCP_SCRIPT],
      env: {
        R360_OBSERVE_FILE: observeCred,
        R360_FAIL_MODE: 'echo-proxy-env',
      },
    });
    assert.equal(addEcho.status, 200, addEcho.text);

    const pingCred = await srvCred.api('GET', '/api/mcp/t16-echo-err/ping');
    assert.equal(pingCred.status, 200, pingCred.text);
    assert.equal(pingCred.json?.status, 'error', `故意报错脚本应返 status=error: ${pingCred.text}`);
    assert.equal(pingCred.json?.needsAuth, false);
    assert.equal(
      pingCred.json?.proxyUsed,
      `http://***@127.0.0.1:${aliveProxy.port}`,
      `含凭据代理的 proxyUsed 须精准遮罩为 http://***@127.0.0.1:<port>，实际: ${pingCred.text}`,
    );
    for (const leak of ['tok_user', 'secret!pass', 'secret%21pass']) {
      assert.equal(pingCred.text.includes(leak), false, `ping 响应严禁泄露代理凭据 "${leak}": ${pingCred.text}`);
    }

    const prevCred = await srvCred.api('POST', '/api/mcp/preview-tools', {
      command: process.execPath,
      args: [STDIO_MCP_SCRIPT],
      env: {
        R360_OBSERVE_FILE: observeCred,
        R360_FAIL_MODE: 'echo-proxy-env',
      },
    });
    assert.equal(prevCred.status, 200, prevCred.text);
    for (const leak of ['tok_user', 'secret!pass', 'secret%21pass']) {
      assert.equal(prevCred.text.includes(leak), false, `preview-tools 响应严禁泄露代理凭据 "${leak}": ${prevCred.text}`);
    }

    const obsCredRows = readObserveLines(observeCred);
    assert.ok(obsCredRows.length >= 1, '应记录到子进程观测日志');
    for (const row of obsCredRows) {
      const proxyVals = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']
        .map((k) => String(row.env?.[k] || ''));
      assert.equal(proxyVals.some((v) => v.includes('127.0.0.1:9')), false, `不可达回环代理（含死 ALL_PROXY）必须被剔除: ${JSON.stringify(row.env)}`);
    }

    // 场景 B：普通无凭据存活代理 -> proxyUsed 原样输出不被误脱敏
    const plainProxyUrl = `http://127.0.0.1:${aliveProxy.port}`;
    srvPlain = await startIsolatedServer({
      tag: 't16-plain',
      isolateNetwork: true,
      sandboxAllowPorts: [aliveProxy.port],
      mockEmptyScutil: true,
      extraEnv: {
        HTTPS_PROXY: plainProxyUrl,
      },
    });

    const addOk = await srvPlain.api('POST', '/api/mcp', {
      name: 't16-plain-ok',
      scope: 'user',
      transport: 'stdio',
      command: process.execPath,
      args: [STDIO_MCP_SCRIPT],
      env: { R360_OBSERVE_FILE: observePlain },
    });
    assert.equal(addOk.status, 200, addOk.text);

    const pingPlain = await srvPlain.api('GET', '/api/mcp/t16-plain-ok/ping');
    assert.equal(pingPlain.status, 200, pingPlain.text);
    assert.equal(pingPlain.json?.status, 'ok', pingPlain.text);
    assert.equal(pingPlain.json?.proxyUsed, plainProxyUrl, `无凭据代理 proxyUsed 须原样输出不被误脱敏: ${pingPlain.text}`);
    assert.equal(String(pingPlain.json?.proxyUsed || '').includes('***'), false);
  } finally {
    if (srvCred) await srvCred.stop();
    if (srvPlain) await srvPlain.stop();
    if (aliveProxy) await aliveProxy.close();
    rmDirSafe(tmp);
  }
});

test('T17 [行为17·代理探测防误认与强制NO_PROXY] 拒认非HTTP与普通Web站点、固定优先级选真实代理并强制注入回环NO_PROXY', async () => {
  const tmp = makeTempDir('t17');
  const closers = [];
  let srv;
  try {
    // 选取空闲常用候选端口构造：非 HTTP 二进制服务、普通本地 Web 站点、真实 HTTP 代理
    const binPort = (await isPortFree(7890)) ? 7890 : null;
    const webPort = (await isPortFree(7891)) ? 7891 : null;
    const proxyCandidatePorts = [];
    for (const p of [1087, 10809, 8118, 20171]) {
      if (await isPortFree(p)) proxyCandidatePorts.push(p);
    }
    assert.ok(binPort && webPort && proxyCandidatePorts.length >= 1, `需要空闲常用候选端口 (bin=${binPort}, web=${webPort}, proxy=${proxyCandidatePorts})`);

    const binSrv = await startBinaryTcpServer(binPort);
    closers.push(() => binSrv.close());
    const webSrv = await startPlainWebServer(webPort);
    closers.push(() => webSrv.close());

    const realProxies = [];
    for (const p of proxyCandidatePorts) {
      const px = await startLocalHttpProxy({ port: p });
      closers.push(() => px.close());
      realProxies.push(px);
    }
    const realProxyUrls = new Set(realProxies.map((p) => p.url));

    // 本地回环靶标，验证注入 NO_PROXY 后本地回环 MCP 直连畅通
    const loopbackTarget = await startLocalHttpStub((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    closers.push(() => loopbackTarget.close());

    const allowPorts = [binPort, webPort, ...proxyCandidatePorts, loopbackTarget.port];
    srv = await startIsolatedServer({
      tag: 't17',
      isolateNetwork: true,
      sandboxAllowPorts: allowPorts,
      mockEmptyScutil: true,
      // 父环境故意不设代理，仅保留自定义 NO_PROXY 验证追加而非覆盖
      extraEnv: { NO_PROXY: 'corp.internal' },
    });

    const obsFile = path.join(tmp, 't17-obs.jsonl');
    const addRes = await srv.api('POST', '/api/mcp', {
      name: 't17-loopback-mcp',
      scope: 'user',
      transport: 'stdio',
      command: process.execPath,
      args: [STDIO_MCP_SCRIPT],
      env: {
        R360_OBSERVE_FILE: obsFile,
        R360_FETCH_LOOPBACK_URL: `${loopbackTarget.base}/ping`,
      },
    });
    assert.equal(addRes.status, 200, addRes.text);

    const ping1 = await srv.api('GET', '/api/mcp/t17-loopback-mcp/ping');
    assert.equal(ping1.status, 200, ping1.text);
    assert.equal(ping1.json?.status, 'ok', `本地回环 MCP 须正常连通: ${ping1.text}`);
    assert.notEqual(ping1.json?.proxyUsed, `http://127.0.0.1:${binPort}`, '严禁将非 HTTP 二进制端口误认为代理');
    assert.notEqual(ping1.json?.proxyUsed, `http://127.0.0.1:${webPort}`, '严禁将普通本地 HTTP Web 站点误认为代理');
    assert.ok(
      realProxyUrls.has(ping1.json?.proxyUsed),
      `应选中真实 HTTP 代理端口之一 ${[...realProxyUrls].join(', ')}，实际 proxyUsed=${ping1.json?.proxyUsed}`,
    );

    // 二次探测应遵循同一固定优先级
    const ping2 = await srv.api('GET', '/api/mcp/t17-loopback-mcp/ping');
    assert.equal(ping2.status, 200);
    assert.equal(ping2.json?.proxyUsed, ping1.json?.proxyUsed, '候选端口探测应具备固定优先级');

    // 验证子进程收到的 NO_PROXY 与 no_proxy 均含 127.0.0.1 / localhost / ::1
    const rows = readObserveLines(obsFile);
    assert.ok(rows.length >= 1, '应记录到子进程环境快照');
    const latestEnv = rows[rows.length - 1].env || {};
    for (const key of ['NO_PROXY', 'no_proxy']) {
      const tokens = String(latestEnv[key] || '').split(',').map((s) => s.trim()).filter(Boolean);
      for (const must of ['127.0.0.1', 'localhost', '::1']) {
        assert.ok(tokens.includes(must), `子进程环境 ${key} 必须包含 "${must}"，实际: ${latestEnv[key]}`);
      }
    }
    assert.ok(loopbackTarget.requests.length >= 1, '本地回环 MCP 应真实直连本地回环靶标');
  } finally {
    if (srv) await srv.stop();
    for (const close of closers.reverse()) {
      try { await close(); } catch { /* ignore */ }
    }
    rmDirSafe(tmp);
  }
});

test('T18 [行为18·无代理自动国内镜像重试且零配置污染] npx与uvx首次直连超时后自动走内置国内镜像成功，不写~/.claude.json与~/.npmrc', async () => {
  const tmp = makeTempDir('t18');
  let srv;
  try {
    const fakeBin = path.join(tmp, 'mirror-bins');
    const obsNpx = path.join(tmp, 'obs-npx.jsonl');
    const obsUvx = path.join(tmp, 'obs-uvx.jsonl');

    writeToolShim(fakeBin, 'npx', STDIO_MCP_SCRIPT, {
      R360_TOOL_KIND: 'npx',
      R360_FAIL_MODE: 'network-until-mirror',
      R360_OBSERVE_FILE: obsNpx,
      R360_TOOL_NAME: 'r360_npx_mirror_tool',
    });
    writeToolShim(fakeBin, 'uvx', STDIO_MCP_SCRIPT, {
      R360_TOOL_KIND: 'uvx',
      R360_FAIL_MODE: 'network-until-mirror',
      R360_OBSERVE_FILE: obsUvx,
      R360_TOOL_NAME: 'r360_uvx_mirror_tool',
    });

    // isolateNetwork: true 且无任何允许代理端口，确保 100% 无可用代理
    srv = await startIsolatedServer({
      tag: 't18',
      extraPathDirs: [fakeBin],
      includeSystemPath: false,
      isolateNetwork: true,
      sandboxAllowPorts: [],
      mockEmptyScutil: true,
    });

    const addNpx = await srv.api('POST', '/api/mcp', {
      name: 't18-npx-srv',
      scope: 'user',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'r360-mirror-pkg'],
    });
    assert.equal(addNpx.status, 200, addNpx.text);

    const addUvx = await srv.api('POST', '/api/mcp', {
      name: 't18-uvx-srv',
      scope: 'user',
      transport: 'stdio',
      command: 'uvx',
      args: ['r360-mirror-py-pkg'],
    });
    assert.equal(addUvx.status, 200, addUvx.text);

    // 1) npx ping：首次直连超时 -> 50s 预算内内置国内镜像重试成功 -> viaMirror: true
    const t0 = Date.now();
    const pingNpx = await srv.api('GET', '/api/mcp/t18-npx-srv/ping', undefined, { timeoutMs: 52_000 });
    assert.ok(Date.now() - t0 < 50_000, 'ping 总耗时须严格在 50s 硬上限内');
    assert.equal(pingNpx.status, 200, pingNpx.text);
    assert.equal(pingNpx.json?.status, 'ok', `npx 镜像重试应连通: ${pingNpx.text}`);
    assert.equal(pingNpx.json?.viaMirror, true, `经内置国内镜像重试成功须返回 viaMirror: true: ${pingNpx.text}`);
    assert.equal(pingNpx.json?.needsAuth, false);
    assert.equal(pingNpx.json?.proxyUsed, null, `无代理时 proxyUsed 须为 null: ${pingNpx.text}`);

    // 2) uvx ping：首次直连超时 -> 内置国内镜像重试成功 -> viaMirror: true
    const pingUvx = await srv.api('GET', '/api/mcp/t18-uvx-srv/ping', undefined, { timeoutMs: 52_000 });
    assert.equal(pingUvx.status, 200, pingUvx.text);
    assert.equal(pingUvx.json?.status, 'ok', `uvx 镜像重试应连通: ${pingUvx.text}`);
    assert.equal(pingUvx.json?.viaMirror, true, `uvx 镜像重试成功须返回 viaMirror: true: ${pingUvx.text}`);
    assert.equal(pingUvx.json?.proxyUsed, null);

    // 3) preview-tools：npx 与 uvx 均支持内置镜像重试并返回 viaMirror: true + 工具清单
    const prevNpx = await srv.api('POST', '/api/mcp/preview-tools', {
      command: 'npx',
      args: ['-y', 'r360-mirror-pkg'],
    }, { timeoutMs: 52_000 });
    assert.equal(prevNpx.status, 200, prevNpx.text);
    assert.equal(prevNpx.json?.viaMirror, true, `npx preview-tools 镜像重试须返 viaMirror: true: ${prevNpx.text}`);
    assert.ok(prevNpx.json?.tools?.some((tool) => tool.name === 'r360_npx_mirror_tool'), `缺少工具清单: ${prevNpx.text}`);

    const prevUvx = await srv.api('POST', '/api/mcp/preview-tools', {
      command: 'uvx',
      args: ['r360-mirror-py-pkg'],
    }, { timeoutMs: 52_000 });
    assert.equal(prevUvx.status, 200, prevUvx.text);
    assert.equal(prevUvx.json?.viaMirror, true, `uvx preview-tools 镜像重试须返 viaMirror: true: ${prevUvx.text}`);
    assert.ok(prevUvx.json?.tools?.some((tool) => tool.name === 'r360_uvx_mirror_tool'), `缺少工具清单: ${prevUvx.text}`);

    // 4) 绝不污染用户 ~/.claude.json 与 ~/.npmrc
    const claudeJsonText = fs.readFileSync(srv.claudeJsonPath, 'utf8');
    assert.equal(DOMESTIC_MIRROR_RE.test(claudeJsonText), false, `绝不得向 ~/.claude.json 写入任何国内镜像配置:\n${claudeJsonText}`);
    assert.equal(/HTTP_PROXY|HTTPS_PROXY|npm_config_registry|UV_DEFAULT_INDEX/i.test(claudeJsonText), false, '绝不得向 ~/.claude.json 写入代理或镜像环境变量');
    assert.equal(fs.existsSync(path.join(srv.home, '.npmrc')), false, '绝不得创建或写入用户 ~/.npmrc');
  } finally {
    if (srv) await srv.stop();
    rmDirSafe(tmp);
  }
});

test('T19 [行为19·企业私服绝不被国内镜像覆盖] 父环境大小写变体及~/.npmrc/uv.toml自定义私服时零镜像变量注入', async () => {
  const tmp = makeTempDir('t19');
  let srvEnv;
  let srvFiles;
  try {
    const fakeBin = path.join(tmp, 'corp-bins');
    const obsEnvNpx = path.join(tmp, 'obs-env-npx.jsonl');
    const obsEnvUvx = path.join(tmp, 'obs-env-uvx.jsonl');
    const obsFileNpx = path.join(tmp, 'obs-file-npx.jsonl');
    const obsFileUvx = path.join(tmp, 'obs-file-uvx.jsonl');

    writeToolShim(fakeBin, 'npx', STDIO_MCP_SCRIPT, {
      R360_TOOL_KIND: 'npx',
      R360_FAIL_MODE: 'always-network-fail',
    });
    writeToolShim(fakeBin, 'uvx', STDIO_MCP_SCRIPT, {
      R360_TOOL_KIND: 'uvx',
      R360_FAIL_MODE: 'always-network-fail',
    });

    // 场景 A：父环境通过大小写变体设置企业私服（NPM_CONFIG_REGISTRY + UV_INDEX_URL）
    srvEnv = await startIsolatedServer({
      tag: 't19-env',
      extraPathDirs: [fakeBin],
      includeSystemPath: false,
      isolateNetwork: true,
      mockEmptyScutil: true,
      extraEnv: {
        NPM_CONFIG_REGISTRY: 'https://npm.corp.internal/repository/npm-group/',
        UV_INDEX_URL: 'https://pypi.corp.internal/simple',
      },
    });

    await srvEnv.api('POST', '/api/mcp', {
      name: 't19-env-npx',
      scope: 'user',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'corp-pkg'],
      env: { R360_OBSERVE_FILE: obsEnvNpx },
    });
    await srvEnv.api('POST', '/api/mcp', {
      name: 't19-env-uvx',
      scope: 'user',
      transport: 'stdio',
      command: 'uvx',
      args: ['corp-py-pkg'],
      env: { R360_OBSERVE_FILE: obsEnvUvx },
    });

    const rEnvNpx = await srvEnv.api('GET', '/api/mcp/t19-env-npx/ping');
    assert.equal(rEnvNpx.status, 200);
    assert.equal(rEnvNpx.json?.status, 'error');
    assert.equal(rEnvNpx.json?.viaMirror, false);

    const rEnvUvx = await srvEnv.api('GET', '/api/mcp/t19-env-uvx/ping');
    assert.equal(rEnvUvx.status, 200);
    assert.equal(rEnvUvx.json?.status, 'error');
    assert.equal(rEnvUvx.json?.viaMirror, false);

    const envNpxRows = readObserveLines(obsEnvNpx);
    assert.ok(envNpxRows.length >= 1, '应记录到 npx 子进程调用');
    for (const row of envNpxRows) {
      assert.equal(row.mirrorDetected, null, `父环境已配企业 npm 私服时严禁注入国内镜像: ${JSON.stringify(row.env)}`);
      const regVal = row.env?.NPM_CONFIG_REGISTRY || row.env?.npm_config_registry || '';
      assert.match(regVal, /npm\.corp\.internal/, `企业 npm 私服配置须保持生效: ${JSON.stringify(row.env)}`);
    }

    const envUvxRows = readObserveLines(obsEnvUvx);
    assert.ok(envUvxRows.length >= 1, '应记录到 uvx 子进程调用');
    for (const row of envUvxRows) {
      assert.equal(row.mirrorDetected, null, `父环境已配企业 PyPI 私服时严禁注入 PyPI 或 Python 托管镜像: ${JSON.stringify(row.env)}`);
      assert.equal(Boolean(row.env?.UV_PYTHON_INSTALL_MIRROR), false, `自定义 PyPI 源场景须整体跳过 Python 托管镜像: ${JSON.stringify(row.env)}`);
    }

    // 场景 B：通过用户文件 ~/.npmrc 与 ~/.config/uv/uv.toml 配置企业私服
    srvFiles = await startIsolatedServer({
      tag: 't19-files',
      extraPathDirs: [fakeBin],
      includeSystemPath: false,
      isolateNetwork: true,
      mockEmptyScutil: true,
    });
    fs.writeFileSync(path.join(srvFiles.home, '.npmrc'), 'registry=https://npmrc.corp.internal/\n', 'utf8');
    const uvCfgDir = path.join(srvFiles.home, '.config', 'uv');
    fs.mkdirSync(uvCfgDir, { recursive: true });
    fs.writeFileSync(path.join(uvCfgDir, 'uv.toml'), '[[index]]\nurl = "https://uvtoml.corp.internal/simple"\ndefault = true\n', 'utf8');

    await srvFiles.api('POST', '/api/mcp', {
      name: 't19-file-npx',
      scope: 'user',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'corp-file-pkg'],
      env: { R360_OBSERVE_FILE: obsFileNpx },
    });
    await srvFiles.api('POST', '/api/mcp', {
      name: 't19-file-uvx',
      scope: 'user',
      transport: 'stdio',
      command: 'uvx',
      args: ['corp-file-py'],
      env: { R360_OBSERVE_FILE: obsFileUvx },
    });

    const rFileNpx = await srvFiles.api('GET', '/api/mcp/t19-file-npx/ping');
    assert.equal(rFileNpx.status, 200);
    assert.equal(rFileNpx.json?.viaMirror, false);

    const rFileUvx = await srvFiles.api('GET', '/api/mcp/t19-file-uvx/ping');
    assert.equal(rFileUvx.status, 200);
    assert.equal(rFileUvx.json?.viaMirror, false);

    for (const row of readObserveLines(obsFileNpx)) {
      assert.equal(row.mirrorDetected, null, `~/.npmrc 已配自定义源时严禁注入国内 npm 镜像: ${JSON.stringify(row.env)}`);
    }
    for (const row of readObserveLines(obsFileUvx)) {
      assert.equal(row.mirrorDetected, null, `uv.toml 已配自定义源时严禁注入 PyPI/Python 国内镜像: ${JSON.stringify(row.env)}`);
      assert.equal(Boolean(row.env?.UV_PYTHON_INSTALL_MIRROR), false, `uv.toml 自定义源场景严禁注入 Python 托管镜像: ${JSON.stringify(row.env)}`);
    }
  } finally {
    if (srvEnv) await srvEnv.stop();
    if (srvFiles) await srvFiles.stop();
    rmDirSafe(tmp);
  }
});

test('T20 [行为20·终局错误直接返回不盲目重试镜像] 401/403/404包不存在与参数错误零镜像重试并原样透出原因', async () => {
  const tmp = makeTempDir('t20');
  let srv;
  try {
    const fakeBin = path.join(tmp, 'term-bins');
    writeToolShim(fakeBin, 'npx', STDIO_MCP_SCRIPT, { R360_TOOL_KIND: 'npx' });

    srv = await startIsolatedServer({
      tag: 't20',
      extraPathDirs: [fakeBin],
      includeSystemPath: false,
      isolateNetwork: true,
      mockEmptyScutil: true,
    });

    const cases = [
      { name: 't20-401', failMode: 'terminal-401', expectedRe: /(401|unauthorized|invalid token)/i },
      { name: 't20-403', failMode: 'terminal-403', expectedRe: /(403|forbidden|access denied)/i },
      { name: 't20-404', failMode: 'terminal-404', expectedRe: /(404|not found|not in this registry)/i },
      { name: 't20-arg', failMode: 'terminal-bad-arg', expectedRe: /(unknown option|invalid-r360-flag|usage)/i },
    ];

    for (const c of cases) {
      const obsFile = path.join(tmp, `${c.name}.jsonl`);
      const add = await srv.api('POST', '/api/mcp', {
        name: c.name,
        scope: 'user',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', `pkg-${c.name}`],
        env: { R360_FAIL_MODE: c.failMode, R360_OBSERVE_FILE: obsFile },
      });
      assert.equal(add.status, 200, add.text);

      const ping = await srv.api('GET', `/api/mcp/${c.name}/ping`);
      assert.equal(ping.status, 200, `${c.name} ping 须返 200: ${ping.text}`);
      assert.equal(ping.json?.status, 'error', `${c.name} 须返 status=error: ${ping.text}`);
      assert.equal(ping.json?.viaMirror, false, `${c.name} 终局错误 viaMirror 恒为 false: ${ping.text}`);
      assert.equal(ping.json?.needsAuth, false, `${c.name} stdio 终局错误 needsAuth 恒为 false: ${ping.text}`);
      const diagText = `${ping.json?.detail || ''}\n${ping.json?.serverMessage || ''}\n${ping.json?.stderr || ''}`;
      assert.match(diagText, c.expectedRe, `${c.name} 须返回真实终局报错原因，实际: ${ping.text}`);

      const rows = readObserveLines(obsFile);
      assert.ok(rows.length >= 1, `${c.name} 应真实执行首次探测`);
      const mirrorRetries = rows.filter((r) => r.mirrorDetected !== null);
      assert.equal(mirrorRetries.length, 0, `${c.name} 遇终局错误绝不得触发二阶段国内镜像重试，实际重试记录: ${JSON.stringify(mirrorRetries)}`);
    }

    // 补充契约覆盖：CLI 返回 Status: - Not checked 时，已登记本地 stdio 自动接管直连返回 ok，未在本地配置条目返回 unknown
    const obsNotChecked = path.join(tmp, 't20-not-checked-ok.jsonl');
    const addNotChecked = await srv.api('POST', '/api/mcp', {
      name: 't20-not-checked-ok',
      scope: 'user',
      transport: 'stdio',
      command: process.execPath,
      args: [STDIO_MCP_SCRIPT],
      env: { R360_OBSERVE_FILE: obsNotChecked },
    });
    assert.equal(addNotChecked.status, 200, addNotChecked.text);

    srv.setCliConfig({
      mcpGetOverrides: {
        't20-not-checked-ok': { statusLine: '- Not checked' },
        't20-not-checked-unlisted': {
          statusLine: '- Not checked',
          scope: 'Project config',
          type: 'stdio',
          command: 'npx -y r360-unlisted-mcp',
        },
      },
    });

    const pingTakeover = await srv.api('GET', '/api/mcp/t20-not-checked-ok/ping');
    assert.equal(pingTakeover.status, 200, `Not checked 本地已登记 stdio ping 须返 200: ${pingTakeover.text}`);
    assert.equal(pingTakeover.json?.status, 'ok', `CLI 返回 Not checked 时已登记本地 stdio 须自动接管直连握手并返回 ok: ${pingTakeover.text}`);
    assert.equal(pingTakeover.json?.needsAuth, false, `Not checked 接管成功 needsAuth 须为 false: ${pingTakeover.text}`);
    assert.equal(pingTakeover.json?.viaMirror, false, `Not checked 接管成功 viaMirror 须为 false: ${pingTakeover.text}`);
    assert.ok(readObserveLines(obsNotChecked).length >= 1, 'Not checked 接管须真实启动本地 stdio MCP 完成直连握手');

    const pingUnknown = await srv.api('GET', '/api/mcp/t20-not-checked-unlisted/ping');
    assert.equal(pingUnknown.status, 200, `Not checked 未登记条目 ping 须返 200: ${pingUnknown.text}`);
    assert.equal(pingUnknown.json?.name, 't20-not-checked-unlisted', `unknown 响应须包含对应 name: ${pingUnknown.text}`);
    assert.equal(pingUnknown.json?.status, 'unknown', `未在本地 ~/.claude.json 配置的 Not checked 条目须返回 status=unknown: ${pingUnknown.text}`);
    assert.equal(pingUnknown.json?.needsAuth, false, `unknown 路径 needsAuth 须为 false: ${pingUnknown.text}`);
    assert.equal(pingUnknown.json?.viaMirror, false, `unknown 路径 viaMirror 须为 false: ${pingUnknown.text}`);
  } finally {
    if (srv) await srv.stop();
    rmDirSafe(tmp);
  }
});
