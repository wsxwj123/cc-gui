// r314-mcp-light-enhance 黑盒验收测试：
// 1. MCP 连接失败透出远程 JSON-RPC Server message（CLI 输出、HTTP JSON-RPC 错误体、HTML 错误页清洗）与前端文案格式化；
// 2. MCP Skills (server:skill) 接入 / 补全菜单（保留原名、source='mcp'、mcpKind='skill'、不误伤插件/项目/内置命令、支持冒号后段匹配）；
// 3. 相邻回归：既有 MCP Prompts (mcp__ / (MCP))、正常 Connected / stdio 失败、slashCommands 既有匹配行为。
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const toUrl = (rel) => pathToFileURL(path.join(ROOT, rel)).href;

const parseMod = await import(toUrl('server/services/native-catalog-parse.js'));
const catalogMod = await import(toUrl('server/services/native-catalog.js'));
const slashMod = await import(toUrl('client/src/utils/slashCommands.js'));

function findFreePort(min = 6741, max = 6769) {
  return new Promise((resolve, reject) => {
    const tryNext = (p) => {
      if (p > max) return reject(new Error(`no free port in ${min}-${max}`));
      const srv = net.createServer();
      srv.once('error', () => tryNext(p + 1));
      srv.listen(p, '127.0.0.1', () => srv.close(() => resolve(p)));
    };
    tryNext(min);
  });
}

function startHttpStub(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({
        server: srv,
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

async function waitHealth(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`backend not ready at ${baseUrl}`);
}

describe('r314 MCP Server message 透出与 MCP Skills 补全', () => {
  const cleanups = [];
  after(async () => {
    for (const fn of cleanups.reverse()) {
      try { await fn(); } catch {}
    }
  });

  // ── A. MCP 连接失败透出远程 Server message（真实隔离后端 HTTP 黑盒）──
  it('T1: GET /api/mcp/:name/ping 透出 CLI 输出中的 Server message、HTTP JSON-RPC 错误体与清洗后的 HTML 摘要，并保持正常/stdio 回归', async () => {
    const stub = await startHttpStub((req, res) => {
      if (req.url === '/rpc-err') {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32001, message: 'Token expired, please re-login' },
        }));
        return;
      }
      if (req.url === '/html-502') {
        res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>502 Bad Gateway</title></head><body><h1>nginx</h1><script>alert(1)</script></body></html>');
        return;
      }
      if (req.url === '/ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    });
    cleanups.push(() => stub.close());

    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r314-mcp-')));
    const home = path.join(tmp, 'home');
    const binDir = path.join(tmp, 'bin');
    const appDataDir = path.join(tmp, 'appdata');
    const localAppDataDir = path.join(tmp, 'localappdata');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.mkdirSync(localAppDataDir, { recursive: true });

    // 跨平台假 claude：模拟 2.1.358 `claude mcp get <name>` 四种响应
    const fakeCliJs = path.join(binDir, 'fake-claude.mjs');
    fs.writeFileSync(fakeCliJs, `
const args = process.argv.slice(2);
const idx = args.indexOf('get');
const name = idx >= 0 ? args[idx + 1] : '';
const stubUrl = ${JSON.stringify(stub.url)};
const bidi = String.fromCharCode(0x202e);
if (name === 'remote-cli-msg') {
  console.log(\`\${name}:
  Scope: User config
  Type: http
  URL: \${stubUrl}/ok
  Status: ✘ Failed to connect
  Server message: \${bidi}Invalid API key: missing bearer token\`);
  process.exit(0);
}
if (name === 'remote-rpc') {
  console.log(\`\${name}:
  Scope: User config
  Type: http
  URL: \${stubUrl}/rpc-err
  Status: ✘ Failed to connect\`);
  process.exit(0);
}
if (name === 'remote-html') {
  console.log(\`\${name}:
  Scope: User config
  Type: http
  URL: \${stubUrl}/html-502
  Status: ✘ Failed to connect\`);
  process.exit(0);
}
if (name === 'remote-ok') {
  console.log(\`\${name}:
  Scope: User config
  Type: http
  URL: \${stubUrl}/ok
  Status: ✓ Connected\`);
  process.exit(0);
}
console.error('unknown server: ' + name);
process.exit(1);
`, 'utf8');

    const shimPath = path.join(binDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
    if (process.platform === 'win32') {
      fs.writeFileSync(shimPath, `@echo off\r\n"${process.execPath}" "${fakeCliJs}" %*\r\n`, 'utf8');
    } else {
      fs.writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "${fakeCliJs}" "$@"\n`, { mode: 0o755 });
    }
    fs.writeFileSync(
      path.join(home, '.claude-gui', 'claude-bin.json'),
      JSON.stringify({ path: shimPath }),
      'utf8',
    );

    const port = await findFreePort(6741, 6769);
    const baseUrl = `http://127.0.0.1:${port}`;
    const childEnv = { ...process.env };
    for (const k of Object.keys(childEnv)) {
      if (k.toLowerCase() === 'path') delete childEnv[k];
    }
    const existingPath = process.env.PATH || process.env.Path || '';
    Object.assign(childEnv, {
      HOME: home,
      USERPROFILE: home,
      APPDATA: appDataDir,
      LOCALAPPDATA: localAppDataDir,
      CLAUDE_CONFIG_DIR: '',
      PORT: String(port),
      CGUI_NO_OPEN: '1',
      CGUI_DISABLE_FILE_WATCHER: '1',
      PATH: `${binDir}${path.delimiter}${existingPath}`,
    });
    const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
      cwd: ROOT,
      env: childEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderrLog = '';
    child.stderr.on('data', (d) => { stderrLog += String(d); });
    cleanups.push(async () => {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((r) => {
          const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} r(); }, 4000);
          child.once('exit', () => { clearTimeout(t); r(); });
        });
      }
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    await waitHealth(baseUrl);

    // 1a) CLI 输出自带 Server message（含双向控制字符需清洗）
    const r1 = await (await fetch(`${baseUrl}/api/mcp/remote-cli-msg/ping`)).json();
    assert.equal(r1.status, 'error', `r1=${JSON.stringify(r1)} stderr=${stderrLog.slice(-300)}`);
    assert.equal(typeof r1.serverMessage, 'string', '应返回字符串字段 serverMessage');
    assert.match(r1.serverMessage, /Invalid API key: missing bearer token/);
    assert.ok(!r1.serverMessage.includes('\u202e'), 'serverMessage 必须清洗双向控制字符');

    // 1b) CLI 未吐 Server message，但远程 HTTP 返回 JSON-RPC 2.0 error 对象
    const r2 = await (await fetch(`${baseUrl}/api/mcp/remote-rpc/ping`)).json();
    assert.equal(r2.status, 'error');
    assert.equal(typeof r2.serverMessage, 'string');
    assert.match(r2.serverMessage, /Token expired, please re-login/);

    // 1c) 远程 HTTP 返回 HTML 502 错误页：不得把原始 HTML 标签直接透出
    const r3 = await (await fetch(`${baseUrl}/api/mcp/remote-html/ping`)).json();
    assert.equal(r3.status, 'error');
    assert.equal(typeof r3.serverMessage, 'string');
    assert.ok(r3.serverMessage.length > 0, 'HTML 502 错误页应提取简短可读摘要');
    assert.match(r3.serverMessage, /502/i);
    assert.ok(!/<html|<body|<script/i.test(r3.serverMessage), `不得包含原始 HTML 标签: ${r3.serverMessage}`);

    // 1d) 回归：正常 Connected
    const r4 = await (await fetch(`${baseUrl}/api/mcp/remote-ok/ping`)).json();
    assert.equal(r4.status, 'ok');
    assert.equal(r4.serverMessage, '');
  });

  // ── B. 前端 ping 文案格式化：有 serverMessage 时不显示误导性子进程挂起兜底 ──
  it('T2: formatPingDetail 存在 serverMessage 时优先展示服务端报错且不显示"未捕获到子进程报错"', async () => {
    const fmtMod = await import(toUrl('client/src/utils/mcpPingFormat.js'));
    assert.equal(typeof fmtMod.formatPingDetail, 'function');

    const withServerMsg = fmtMod.formatPingDetail({
      status: 'error',
      ms: 120,
      httpStatus: 401,
      detail: 'Failed to connect',
      serverMessage: 'Invalid API key',
      stderr: '',
    });
    assert.match(withServerMsg, /Invalid API key/);
    assert.ok(!withServerMsg.includes('未捕获到子进程报错'), `有 serverMessage 时不应误显兜底文案: ${withServerMsg}`);

    const emptyErr = fmtMod.formatPingDetail({
      status: 'error',
      ms: 80,
      httpStatus: null,
      detail: 'Failed to connect',
      serverMessage: '',
      stderr: '',
    });
    assert.match(emptyErr, /未捕获到子进程报错/);

    const okText = fmtMod.formatPingDetail({
      status: 'ok',
      ms: 42,
      httpStatus: 200,
      detail: 'connected',
      serverMessage: '',
      stderr: '',
    });
    assert.equal(okText, '42ms · HTTP 200 · connected');
  });

  // ── C. MCP Skills (server:skill) 解析与活会话 /api/slash-commands 接入 ──
  it('T3: buildMcpCommandList 识别活会话 MCP Skills (server:skill) 并保留原名，不误伤插件/项目/内置命令且向后兼容旧 MCP Prompts', () => {
    const sessionCommands = [
      { name: 'compact', description: 'Compact conversation', builtin: true },
      { name: 'frontend:deploy', description: 'Deploy frontend (project)', argumentHint: '' },
      { name: 'r229plug:pl-skill', description: '(r229plug) Plugin skill', argumentHint: '' },
      { name: 'r229-http:http_prompt (MCP)', description: 'Legacy MCP prompt', argumentHint: '<arg>' },
      { name: 'github:review', description: 'Review pull request via MCP skill', argumentHint: '<pr-number>' },
      { name: 'linear:triage', description: '', argumentHint: '' },
    ];
    const list = parseMod.buildMcpCommandList(sessionCommands, {
      pluginNames: new Set(['r229plug']),
      baseCommandNames: new Set(['compact', 'frontend:deploy', 'r229plug:pl-skill']),
    });
    const byName = Object.fromEntries(list.map((c) => [c.name, c]));

    assert.ok(byName['/github:review'], `应保留原名 /github:review，实际=${JSON.stringify(list)}`);
    assert.equal(byName['/github:review'].source, 'mcp');
    assert.equal(byName['/github:review'].mcpKind, 'skill');
    assert.equal(byName['/github:review'].argumentHint, '<pr-number>');
    assert.equal(byName['/github:review'].desc, 'Review pull request via MCP skill');

    assert.ok(byName['/linear:triage'], '空描述的 MCP Skill 也应保留并给默认非空说明');
    assert.equal(byName['/linear:triage'].source, 'mcp');
    assert.equal(byName['/linear:triage'].mcpKind, 'skill');
    assert.ok(byName['/linear:triage'].desc.trim().length > 0);

    // 原有 MCP Prompt 保持 mcp__ 写法兼容
    assert.ok(byName['/mcp__r229-http__http_prompt'], '原有 (MCP) 提示命令须保持 mcp__ 兼容');
    assert.equal(byName['/mcp__r229-http__http_prompt'].source, 'mcp');

    // 不得误收内置/项目/插件命令
    assert.equal(byName['/compact'], undefined);
    assert.equal(byName['/frontend:deploy'], undefined);
    assert.equal(byName['/r229plug:pl-skill'], undefined);

    // 回归：不传 opts 时与既有 P9 行为逐字一致，不自动把未知冒号命令当 MCP
    const legacy = parseMod.buildMcpCommandList(sessionCommands);
    assert.deepEqual(legacy.map((c) => c.name), ['/mcp__r229-http__http_prompt']);
  });

  it('T4: native-catalog readCommands 与 readMcpTools 端到端透出活会话 MCP Skills 与失败 serverMessage', async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r314-cat-')));
    const home = path.join(tmp, 'home');
    const ws = path.join(home, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const baseCommands = [
      { name: 'compact', description: 'Compact', builtin: true },
      { name: 'myplug:hello', description: '(myplug) hello' },
      { name: 'team:build', description: 'Build (project)' },
    ];
    const fakeSession = {
      sessionId: 'sess-r314',
      cwd: ws,
      query: {
        supportedCommands: async () => [
          ...baseCommands,
          { name: 'acme-mcp:deploy-preview', description: 'Deploy preview environment', argumentHint: '<branch>' },
          { name: 'acme-mcp:old_prompt (MCP)', description: 'Old prompt' },
        ],
        mcpServerStatus: async () => [
          {
            name: 'broken-remote',
            status: 'failed',
            scope: 'user',
            error: 'Connection closed',
            serverMessage: 'Quota exceeded for workspace',
          },
        ],
      },
    };

    const cat = catalogMod.createNativeCatalog({
      home: () => home,
      resolveCli: () => '/fake/claude',
      isTrusted: async () => true,
      resolveWorkspace: async (p) => ({ ok: true, lexical: p, real: p }),
      query: () => ({
        initializationResult: async () => ({
          commands: baseCommands,
          agents: [],
          plugins: [{ name: 'myplug' }],
        }),
        mcpServerStatus: async () => [],
        close: () => {},
        [Symbol.asyncIterator]: async function* () {},
      }),
    });
    cat.setLiveQueryLookup({
      list: ({ sessionId }) => (sessionId === 'sess-r314' ? [fakeSession] : []),
    });

    // 带 sessionId：拿到活会话 MCP Skill 与旧 MCP Prompt
    const withSess = await cat.readCommands({ cwd: ws, sessionId: 'sess-r314' });
    const namesWithSess = (withSess.commands || []).map((c) => c.name);
    assert.ok(namesWithSess.includes('/acme-mcp:deploy-preview'), `应包含 MCP Skill，实际=${JSON.stringify(namesWithSess)}`);
    const skillEntry = withSess.commands.find((c) => c.name === '/acme-mcp:deploy-preview');
    assert.equal(skillEntry.source, 'mcp');
    assert.equal(skillEntry.mcpKind, 'skill');
    assert.ok(namesWithSess.includes('/mcp__acme-mcp__old_prompt'));

    // 不带 sessionId：只列清单命令，不含活会话 MCP Skill
    const noSess = await cat.readCommands({ cwd: ws });
    assert.ok(!(noSess.commands || []).some((c) => c.name === '/acme-mcp:deploy-preview'));

    // readMcpTools：失败状态透出 serverMessage
    const tools = await cat.readMcpTools({ cwd: ws, name: 'broken-remote', sessionId: 'sess-r314' });
    assert.equal(tools.status, 'failed', `应返回 failed，实际=${JSON.stringify(tools)}`);
    assert.ok(
      tools.serverMessage === 'Quota exceeded for workspace' || String(tools.error || '').includes('Quota exceeded for workspace'),
      `应透出 serverMessage，实际=${JSON.stringify(tools)}`,
    );
  });

  // ── D. 前端 slash 补全匹配 MCP Skills server:skill ──
  it('T5: filterSlashCommands 支持 /server:skill 完整前缀与冒号后段 skill 名匹配，且整串前缀优先、既有规则零回归', () => {
    const cmds = [
      { name: '/review-local', desc: 'local', source: 'project', requiresAnthropic: false },
      { name: '/github:review', desc: 'MCP review skill', source: 'mcp', mcpKind: 'skill', requiresAnthropic: false },
      { name: '/github:issue', desc: 'MCP issue skill', source: 'mcp', mcpKind: 'skill', requiresAnthropic: false },
      { name: '/cost', desc: 'cost', source: 'builtin', requiresAnthropic: 'full' },
    ];

    // 整串前缀匹配
    assert.deepEqual(
      slashMod.filterSlashCommands(cmds, '/github:', true).map((c) => c.name),
      ['/github:review', '/github:issue'],
    );
    assert.deepEqual(
      slashMod.filterSlashCommands(cmds, '/github:rev', true).map((c) => c.name),
      ['/github:review'],
    );

    // 冒号后段 skill 名匹配：/rev 同时命中 /review-local（整串前缀优先）和 /github:review（后段匹配）
    assert.deepEqual(
      slashMod.filterSlashCommands(cmds, '/rev', true).map((c) => c.name),
      ['/review-local', '/github:review'],
    );

    // 回归：不以 / 开头返回空；非官方端点 full 命令沉底
    assert.deepEqual(slashMod.filterSlashCommands(cmds, 'github:review', true), []);
    const allThird = slashMod.filterSlashCommands(cmds, '/', false).map((c) => c.name);
    assert.equal(allThird[allThird.length - 1], '/cost');
  });

  // ── E. 相邻回归：既有命令解析与过滤行为零破坏 ──
  it('T6（回归）: buildCommandList 丢弃 MCP 提示并保留插件/项目/内置来源，filterSlashCommands 既有前缀与沉底规则不变', () => {
    const list = parseMod.buildCommandList([
      { name: 'compact', description: 'Compact', builtin: true },
      { name: 'myplug:run', description: '(myplug) run' },
      { name: 'srv:prompt (MCP)', description: 'mcp prompt' },
    ], new Set(['myplug']));
    assert.deepEqual(list.map((c) => `${c.name}:${c.source}`), ['/compact:builtin', '/myplug:run:plugin']);

    const filtered = slashMod.filterSlashCommands([
      { name: '/cost', requiresAnthropic: 'full' },
      { name: '/compact', requiresAnthropic: 'partial' },
      { name: '/context', requiresAnthropic: false },
    ], '/co', false);
    assert.deepEqual(filtered.map((c) => c.name), ['/compact', '/context', '/cost']);
  });
});
