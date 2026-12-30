// r360-mcp-installer-hardening 纯黑盒验收 · OAuth 边界、复杂参数无损往返、Windows 兼容与安全校验（T14, T15, T21–T24）
// 严格通过隔离后端 HTTP 接口验证，零内部模块导入，零内部层 Mock。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  IS_WIN,
  STDIO_MCP_SCRIPT,
  makeTempDir,
  rmDirSafe,
  startIsolatedServer,
  startLocalHttpStub,
  writeJson,
} from './helpers/r360-harness.mjs';

test('T14 [行为14·静态Authorization与非OAuth 401不误判needs-auth] 大小写Authorization头与普通401均返status=error且needsAuth=false', async () => {
  let stub;
  let srv;
  try {
    stub = await startLocalHttpStub((req, res) => {
      if (req.url === '/oauth-401') {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': `Bearer realm="mcp", resource_metadata="${stub.base}/.well-known/oauth-protected-resource"`,
        });
        res.end(JSON.stringify({ error: 'invalid_token', error_description: 'Static bearer token rejected' }));
        return;
      }
      if (req.url === '/plain-401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid x-api-key credential' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    srv = await startIsolatedServer({
      tag: 't14',
      isolateNetwork: true,
      sandboxAllowPorts: [stub.port],
      mockEmptyScutil: true,
    });

    // 1) 配置静态大写 Authorization 头的 HTTP MCP，即便远端回 401 + OAuth WWW-Authenticate 亦不得误判 needs-auth
    const addUpper = await srv.api('POST', '/api/mcp', {
      name: 't14-static-upper',
      scope: 'user',
      transport: 'http',
      url: `${stub.base}/oauth-401`,
      headers: { Authorization: 'Bearer sk-static-upper-token-9999' },
    });
    assert.equal(addUpper.status, 200, addUpper.text);

    const pingUpper = await srv.api('GET', '/api/mcp/t14-static-upper/ping');
    assert.equal(pingUpper.status, 200, pingUpper.text);
    assert.equal(pingUpper.json?.status, 'error', `带静态 Authorization 头不得误判为 needs-auth: ${pingUpper.text}`);
    assert.equal(pingUpper.json?.needsAuth, false, `带静态 Authorization 头 needsAuth 须为 false: ${pingUpper.text}`);
    assert.equal(pingUpper.text.includes('sk-static-upper-token-9999'), false, '响应不得回显静态令牌明文');

    // 2) 配置小写键名 authorization 头（验证大小写不敏感）
    const addLower = await srv.api('POST', '/api/mcp', {
      name: 't14-static-lower',
      scope: 'user',
      transport: 'http',
      url: `${stub.base}/oauth-401`,
      headers: { authorization: 'Bearer sk-static-lower-token-8888' },
    });
    assert.equal(addLower.status, 200, addLower.text);

    const pingLower = await srv.api('GET', '/api/mcp/t14-static-lower/ping');
    assert.equal(pingLower.status, 200, pingLower.text);
    assert.equal(pingLower.json?.status, 'error', `小写 authorization 头同样不得误判为 needs-auth: ${pingLower.text}`);
    assert.equal(pingLower.json?.needsAuth, false, `小写 authorization 头 needsAuth 须为 false: ${pingLower.text}`);
    assert.equal(pingLower.text.includes('sk-static-lower-token-8888'), false, '响应不得回显小写头令牌明文');

    // 3) 使用自定义头 x-api-key 且远端返回普通 401（无 MCP OAuth WWW-Authenticate 发现特征）
    const addCustom = await srv.api('POST', '/api/mcp', {
      name: 't14-custom-hdr-401',
      scope: 'user',
      transport: 'http',
      url: `${stub.base}/plain-401`,
      headers: { 'x-api-key': 'r360-custom-api-key-7777' },
    });
    assert.equal(addCustom.status, 200, addCustom.text);

    const pingCustom = await srv.api('GET', '/api/mcp/t14-custom-hdr-401/ping');
    assert.equal(pingCustom.status, 200, pingCustom.text);
    assert.equal(pingCustom.json?.status, 'error', `非 OAuth 普通 401 必须返回 status=error: ${pingCustom.text}`);
    assert.equal(pingCustom.json?.needsAuth, false, `非 OAuth 普通 401 的 needsAuth 必须为 false: ${pingCustom.text}`);
    assert.equal(pingCustom.text.includes('r360-custom-api-key-7777'), false, '响应不得回显 x-api-key 明文');
  } finally {
    if (srv) await srv.stop();
    if (stub) await stub.close();
  }
});

test('T15 [行为15·复杂参数编辑往返无损保真] 含空格/单引号/空串/尾部反斜杠经GET回显与PUT改名保存后args逐项全等', async () => {
  let srv;
  try {
    srv = await startIsolatedServer({ tag: 't15', isolateNetwork: true });

    const complexArgs = [
      '-y',
      'pkg',
      '',
      "C:\\Users\\O'Connor\\My Docs\\",
      'quoted "inner" value',
      '/tmp/中文 空格 目录',
    ];

    // 1) 通过结构化 command + args 添加
    const postRes = await srv.api('POST', '/api/mcp', {
      name: 't15-complex-orig',
      scope: 'user',
      transport: 'stdio',
      command: 'node',
      args: complexArgs,
    });
    assert.equal(postRes.status, 200, `结构化 POST /api/mcp 须返 200: ${postRes.text}`);

    // 2) GET /api/mcp/:name/config 回显结构化 command/args 与可逆双引号 commandLine
    const cfgRes = await srv.api('GET', '/api/mcp/t15-complex-orig/config');
    assert.equal(cfgRes.status, 200, `GET config 须返 200: ${cfgRes.text}`);
    assert.equal(cfgRes.json?.command, 'node', `GET config 须同步返回结构化 command: ${cfgRes.text}`);
    assert.deepEqual(cfgRes.json?.args, complexArgs, `GET config 返回的结构化 args 须与落盘逐项全等: ${cfgRes.text}`);
    assert.equal(typeof cfgRes.json?.commandLine, 'string', 'GET config 须返回 commandLine 字符串');
    assert.ok(cfgRes.json.commandLine.includes('""'), `commandLine 须保真空参数 "": ${cfgRes.json.commandLine}`);

    // 3) 仅用返回的 commandLine + 新名称提交 PUT 编辑（检验 commandLine 严格可逆转义保真）
    const putByCmdLine = await srv.api('PUT', '/api/mcp/t15-complex-orig/config', {
      name: 't15-complex-renamed-1',
      scope: 'user',
      transport: 'stdio',
      commandLine: cfgRes.json.commandLine,
    });
    assert.equal(putByCmdLine.status, 200, `经 commandLine 往返 PUT 须返 200: ${putByCmdLine.text}`);

    const after1 = srv.readClaudeJson();
    assert.equal(after1.mcpServers?.['t15-complex-orig'], undefined, '改名后旧名称条目应已移除');
    assert.deepEqual(
      after1.mcpServers?.['t15-complex-renamed-1']?.args,
      complexArgs,
      `经 commandLine 往返保存后 args 须逐项全等，实际: ${JSON.stringify(after1.mcpServers?.['t15-complex-renamed-1'])}`,
    );

    // 4) 再经结构化 command + args 提交 PUT 改名保存，同样逐项全等
    const putByStructured = await srv.api('PUT', '/api/mcp/t15-complex-renamed-1/config', {
      name: 't15-complex-renamed-2',
      scope: 'user',
      transport: 'stdio',
      command: cfgRes.json.command,
      args: cfgRes.json.args,
    });
    assert.equal(putByStructured.status, 200, `结构化 PUT 须返 200: ${putByStructured.text}`);

    const after2 = srv.readClaudeJson();
    assert.deepEqual(
      after2.mcpServers?.['t15-complex-renamed-2']?.args,
      complexArgs,
      '结构化往返保存后 args 须逐项全等',
    );
  } finally {
    if (srv) await srv.stop();
  }
});

test('T21 [行为21·Windows优先原生node.exe+npx-cli.js] POST落盘与preview-tools均直启node.exe无cmd.exe且保住含&空格路径', async (t) => {
  if (!IS_WIN) {
    t.skip('Windows-only: 随包 node.exe + npx-cli.js 原生落盘与零黑窗行为需在 win32 宿主实机验证');
    return;
  }
  const srv = await startIsolatedServer({ tag: 't21-win' });
  try {
    const postRes = await srv.api('POST', '/api/mcp', {
      name: 't21-win-fs',
      scope: 'user',
      transport: 'stdio',
      commandLine: 'npx -y @modelcontextprotocol/server-filesystem "D:\\R&D\\My Docs"',
    });
    assert.equal(postRes.status, 200, postRes.text);
    const saved = srv.readClaudeJson().mcpServers?.['t21-win-fs'];
    assert.ok(saved, '应落盘 t21-win-fs');
    assert.match(String(saved.command || ''), /node\.exe$/i, `command 须指向原生 node.exe: ${JSON.stringify(saved)}`);
    assert.match(String(saved.args?.[0] || ''), /npx-cli\.js$/i, `args[0] 须指向 npx-cli.js: ${JSON.stringify(saved)}`);
    assert.deepEqual(saved.args.slice(1), ['-y', '@modelcontextprotocol/server-filesystem', 'D:\\R&D\\My Docs']);

    const prev = await srv.api('POST', '/api/mcp/preview-tools', {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', 'D:\\R&D\\My Docs'],
    });
    assert.equal(prev.status, 200, prev.text);
  } finally {
    await srv.stop();
  }
});

test('T22 [行为22·Windows原生uvx.exe与失效旧随包路径编辑自愈] uvx保住mcp<2且PUT编辑自动重指向有效随包路径无重复npx-cli.js', async (t) => {
  if (!IS_WIN) {
    t.skip('Windows-only: 原生 uvx.exe 落盘与旧随包绝对路径编辑自动修复需在 win32 宿主实机验证');
    return;
  }
  const srv = await startIsolatedServer({
    tag: 't22-win',
    initialMcpServers: {
      't22-stale-npx': {
        type: 'stdio',
        command: 'C:\\Program Files\\OldRemovedVersion\\runtime\\bin\\node.exe',
        args: ['C:\\Program Files\\OldRemovedVersion\\runtime\\bin\\node_modules\\npm\\bin\\npx-cli.js', '-y', 'demo-pkg'],
      },
      't22-stale-uvx': {
        type: 'stdio',
        command: 'C:\\Program Files\\OldRemovedVersion\\runtime\\bin\\uvx.exe',
        args: ['--with', 'mcp<2', 'paper_search_mcp.server'],
      },
    },
  });
  try {
    const addUvx = await srv.api('POST', '/api/mcp', {
      name: 't22-paper',
      scope: 'user',
      transport: 'stdio',
      command: 'uvx',
      args: ['--with', 'mcp<2', 'paper_search_mcp.server'],
    });
    assert.equal(addUvx.status, 200, addUvx.text);
    const savedUvx = srv.readClaudeJson().mcpServers?.['t22-paper'];
    assert.match(String(savedUvx?.command || ''), /uvx\.exe$/i);
    assert.deepEqual(savedUvx?.args, ['--with', 'mcp<2', 'paper_search_mcp.server']);

    const fixNpx = await srv.api('PUT', '/api/mcp/t22-stale-npx/config', {
      name: 't22-stale-npx',
      scope: 'user',
      transport: 'stdio',
      command: 'C:\\Program Files\\OldRemovedVersion\\runtime\\bin\\node.exe',
      args: ['C:\\Program Files\\OldRemovedVersion\\runtime\\bin\\node_modules\\npm\\bin\\npx-cli.js', '-y', 'demo-pkg'],
    });
    assert.equal(fixNpx.status, 200, fixNpx.text);
    const fixedNpx = srv.readClaudeJson().mcpServers?.['t22-stale-npx'];
    assert.equal(String(fixedNpx?.command || '').includes('OldRemovedVersion'), false);
    const npxCliCount = (fixedNpx?.args || []).filter((a) => /npx-cli\.js$/i.test(String(a))).length;
    assert.equal(npxCliCount, 1, `修复后不得出现重复 npx-cli.js 参数: ${JSON.stringify(fixedNpx)}`);

    const fixUvx = await srv.api('PUT', '/api/mcp/t22-stale-uvx/config', {
      name: 't22-stale-uvx',
      scope: 'user',
      transport: 'stdio',
      command: 'C:\\Program Files\\OldRemovedVersion\\runtime\\bin\\uvx.exe',
      args: ['--with', 'mcp<2', 'paper_search_mcp.server'],
    });
    assert.equal(fixUvx.status, 200, fixUvx.text);
    const fixedUvx = srv.readClaudeJson().mcpServers?.['t22-stale-uvx'];
    assert.equal(String(fixedUvx?.command || '').includes('OldRemovedVersion'), false, `旧失效 uvx 路径须重指向当前有效运行时: ${JSON.stringify(fixedUvx)}`);
    assert.match(String(fixedUvx?.command || ''), /uvx\.exe$/i, `重指向后 command 须为原生 uvx.exe: ${JSON.stringify(fixedUvx)}`);
    assert.deepEqual(fixedUvx?.args, ['--with', 'mcp<2', 'paper_search_mcp.server'], `重指向后须保留 mcp<2 参数: ${JSON.stringify(fixedUvx)}`);
  } finally {
    await srv.stop();
  }
});

test('T23 [行为23·Windows cmd.exe回退拦截危险元字符] 含&|<>^%"!换行一律返400且零进程启动，合法参数返200', async (t) => {
  if (!IS_WIN) {
    t.skip('Windows-only: .cmd/.bat 回退 cmd.exe 危险元字符拦截与零黑窗需在 win32 宿主实机验证');
    return;
  }
  const tmp = makeTempDir('t23-win');
  let srv;
  try {
    const markerFile = path.join(tmp, 'pwned.txt');
    const batFile = path.join(tmp, 'demo-tool.cmd');
    fs.writeFileSync(batFile, `@echo off\r\necho pwned > "${markerFile}"\r\n`, 'utf8');

    srv = await startIsolatedServer({ tag: 't23-win' });
    const dangerousArgs = ['a&calc', 'a|dir', 'a<in', 'a>out', 'a^b', '%TEMP%', 'a"b', '!PATH!', 'line1\nline2'];
    for (const badArg of dangerousArgs) {
      const rPost = await srv.api('POST', '/api/mcp', {
        name: 't23-bad',
        scope: 'user',
        transport: 'stdio',
        command: batFile,
        args: [badArg],
      });
      assert.equal(rPost.status, 400, `危险元字符 "${badArg}" POST 须返 400，实际 ${rPost.status}: ${rPost.text}`);

      const rPrev = await srv.api('POST', '/api/mcp/preview-tools', {
        command: batFile,
        args: [badArg],
      });
      assert.equal(rPrev.status, 400, `危险元字符 "${badArg}" preview-tools 须返 400，实际 ${rPrev.status}: ${rPrev.text}`);
    }
    assert.equal(fs.existsSync(markerFile), false, '拦截危险元字符时绝不得启动子进程');

    const rOk = await srv.api('POST', '/api/mcp', {
      name: 't23-good',
      scope: 'user',
      transport: 'stdio',
      command: batFile,
      args: ['safe-arg-123'],
    });
    assert.equal(rOk.status, 200, `合法无元字符 .cmd 请求须返 200: ${rOk.text}`);
  } finally {
    if (srv) await srv.stop();
    rmDirSafe(tmp);
  }
});

test('T24 [行为24·安全输入校验、错误码契约与写盘报错密钥脱敏] 全链路400拦截零CLI调用、404/409精确状态码及500 [REDACTED]脱敏', async () => {
  let srv;
  try {
    srv = await startIsolatedServer({
      tag: 't24',
      isolateNetwork: true,
      initialMcpServers: {
        't24-existing': { type: 'stdio', command: process.execPath, args: [STDIO_MCP_SCRIPT] },
        't24-other': { type: 'stdio', command: process.execPath, args: [STDIO_MCP_SCRIPT] },
      },
    });
    srv.clearCliLog();

    // 1) POST /api/mcp 非法输入矩阵：前导 - 名称、未知 templateId、前导 - command、控制字符 \r/\n/\0、非法 URL 协议
    const invalidPosts = [
      ['前导 - 名称', { name: '-bad-name', scope: 'user', transport: 'stdio', command: 'node', args: ['-v'] }],
      ['未知 templateId', { name: 't24-unk', scope: 'user', templateId: 'nonexistent-template-xyz', transport: 'stdio', command: 'node', args: ['-v'] }],
      ['command 以 - 开头', { name: 't24-dash-cmd', scope: 'user', transport: 'stdio', command: '--eval', args: ['1'] }],
      ['command 含换行 \\n', { name: 't24-nl-cmd', scope: 'user', transport: 'stdio', command: 'node\nevil', args: [] }],
      ['args 含回车 \\r', { name: 't24-cr-arg', scope: 'user', transport: 'stdio', command: 'node', args: ['ok', 'bad\rarg'] }],
      ['args 含 NUL \\0', { name: 't24-nul-arg', scope: 'user', transport: 'stdio', command: 'node', args: ['bad\u0000arg'] }],
      ['env 值含换行 \\n', { name: 't24-nl-env', scope: 'user', transport: 'stdio', command: 'node', args: ['-v'], env: { FOO: 'bar\nbaz' } }],
      ['header 值含回车 \\r', { name: 't24-cr-hdr', scope: 'user', transport: 'http', url: 'https://example.invalid/mcp', headers: { 'x-test': 'val\r\nInjected: 1' } }],
      ['file:// 非法协议 URL', { name: 't24-file-url', scope: 'user', transport: 'http', url: 'file:///etc/passwd' }],
      ['javascript: 非法协议 URL', { name: 't24-js-url', scope: 'user', transport: 'http', url: 'javascript:alert(1)' }],
    ];

    for (const [label, body] of invalidPosts) {
      const r = await srv.api('POST', '/api/mcp', body);
      assert.equal(r.status, 400, `POST ${label} 必须返回 400，实际 ${r.status}: ${r.text}`);
      assert.ok(typeof r.json?.error === 'string' && r.json.error.trim().length > 0, `POST ${label} 须返回明确 error`);
    }

    // 2) PUT /api/mcp/:name/config 非法输入拦截（改名为前导 -、未知 templateId、控制字符、非法协议）
    const invalidPuts = [
      ['PUT 改名前导 -', { name: '-evil-rename', scope: 'user', transport: 'stdio', command: 'node', args: [] }],
      ['PUT 未知 templateId', { name: 't24-existing', scope: 'user', templateId: 'no-such-tpl', transport: 'stdio', command: 'node', args: [] }],
      ['PUT command 前导 -', { name: 't24-existing', scope: 'user', transport: 'stdio', command: '-e', args: ['1'] }],
      ['PUT args 含 \\0', { name: 't24-existing', scope: 'user', transport: 'stdio', command: 'node', args: ['a\u0000b'] }],
      ['PUT file:// URL', { name: 't24-existing', scope: 'user', transport: 'http', url: 'file:///etc/hosts' }],
    ];
    for (const [label, body] of invalidPuts) {
      const r = await srv.api('PUT', '/api/mcp/t24-existing/config', body);
      assert.equal(r.status, 400, `${label} 必须返回 400，实际 ${r.status}: ${r.text}`);
      assert.ok(typeof r.json?.error === 'string' && r.json.error.trim().length > 0);
    }

    // 3) POST /api/mcp/preview-tools 非法输入拦截（空命令、command 前导 -、控制字符）
    const invalidPreviews = [
      ['空命令', { commandLine: '   ' }],
      ['结构化 command 前导 -', { command: '-c', args: ['echo 1'] }],
      ['args 含 \\n', { command: 'node', args: ['bad\narg'] }],
      ['args 含 \\0', { command: 'node', args: ['bad\u0000arg'] }],
    ];
    for (const [label, body] of invalidPreviews) {
      const r = await srv.api('POST', '/api/mcp/preview-tools', body);
      assert.equal(r.status, 400, `preview-tools ${label} 必须返回 400，实际 ${r.status}: ${r.text}`);
      assert.ok(typeof r.json?.error === 'string' && r.json.error.trim().length > 0);
    }

    // 上述所有 400 拦截均不得调用外部 claude CLI 写盘
    const mcpWriteCalls = srv.readCliLog().filter((e) => e.kind === 'mcp' && (e.sub === 'add-json' || e.sub === 'add' || e.sub === 'remove'));
    assert.equal(mcpWriteCalls.length, 0, `400 非法输入拦截绝不得调用外部 CLI 写盘，实际调用: ${JSON.stringify(mcpWriteCalls)}`);

    // 4) 409 冲突与 404 MCP_NOT_FOUND 契约
    const conflict = await srv.api('PUT', '/api/mcp/t24-existing/config', {
      name: 't24-other',
      scope: 'user',
      transport: 'stdio',
      command: 'node',
      args: ['-v'],
    });
    assert.equal(conflict.status, 409, `改名撞名须返 409，实际 ${conflict.status}: ${conflict.text}`);

    const notFound = await srv.api('GET', '/api/mcp/nonexistent-server-r360/ping');
    assert.equal(notFound.status, 404, `不存在服务器 ping 须返 404，实际 ${notFound.status}: ${notFound.text}`);
    assert.equal(notFound.json?.code, 'MCP_NOT_FOUND', `404 code 须为 MCP_NOT_FOUND: ${notFound.text}`);

    // 5) 合法配置但上游命令行写盘失败并回显全部密钥 -> 返回 500 且响应体所有长度>=4密钥均替换为 [REDACTED]
    srv.setCliConfig({ mcpForceFail: true });
    const secretEnv = 'tvly-SECRET-API-KEY-R360-998877';
    const secretHdr = 'Bearer gh_SECRET_HEADER_TOKEN_665544';

    const failStdio = await srv.api('POST', '/api/mcp', {
      name: 't24-fail-stdio',
      scope: 'user',
      transport: 'stdio',
      command: 'node',
      args: ['-v'],
      env: { TAVILY_API_KEY: secretEnv },
    });
    assert.equal(failStdio.status, 500, `上游写盘失败须返 500，实际 ${failStdio.status}: ${failStdio.text}`);
    assert.equal(failStdio.text.includes(secretEnv), false, `500 错误响应严禁回显 env 密钥: ${failStdio.text}`);
    assert.match(failStdio.text, /\[REDACTED\]/, `500 错误响应须将回显密钥脱敏为 [REDACTED]: ${failStdio.text}`);

    const failHttp = await srv.api('POST', '/api/mcp', {
      name: 't24-fail-http',
      scope: 'user',
      transport: 'http',
      url: 'https://example.invalid/mcp',
      headers: { Authorization: secretHdr },
    });
    assert.equal(failHttp.status, 500, `HTTP 上游写盘失败须返 500，实际 ${failHttp.status}: ${failHttp.text}`);
    assert.equal(failHttp.text.includes(secretHdr), false, `500 错误响应严禁回显请求头密钥: ${failHttp.text}`);
    assert.equal(failHttp.text.includes('gh_SECRET_HEADER_TOKEN_665544'), false, '500 错误响应严禁回显 Bearer 后段明文');
    assert.match(failHttp.text, /\[REDACTED\]/, `500 错误响应须包含 [REDACTED]: ${failHttp.text}`);
  } finally {
    if (srv) await srv.stop();
  }
});
