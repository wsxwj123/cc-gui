// r313-sdk-0358-upgrade 黑盒验收测试 · 组 1：会话初始化投递、低版本回退、原生探测与 MCP stdin 安全通道
// 覆盖接口文档行为清单 1–9 及对应错误契约（全部经公开 HTTP API、SSE 流、CLI 进程参数与配置文件观测）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  WIN_SDK_FAKE_CLI_SKIP,
  createIsolatedServer as _createIsolatedServer,
  sleep,
  uniq,
  waitFor,
} from './helpers/harness.mjs';

const createIsolatedServer = (tag, opts = {}) => _createIsolatedServer(tag, { portRange: [6711, 6719], ...opts });

const hasFlag = (argv, flag) => argv.some((a) => a === flag || a.startsWith(`${flag}=`));
const isProcessAlive = (pid) => {
  try { process.kill(Number(pid), 0); return true; } catch (e) { return !(e && e.code === 'ESRCH'); }
};

async function enableFakeComputerUse(inst) {
  const en = await inst.api('POST', '/api/computer-use/enable', { enabled: true });
  assert.equal(en.status, 200, `前置: 开启电脑操控应 200: ${en.text}`);
  const ws = await inst.openWs();
  try {
    const tokMsg = await ws.waitMsg((m) => m && m.type === 'cu:grant-token' && typeof m.token === 'string', 10_000);
    assert.ok(tokMsg?.token, '前置: WS 应下发 cu:grant-token');
    const gr = await inst.api(
      'POST',
      '/api/computer-use/grants',
      { bundleId: 'com.apple.TextEdit', name: 'TextEdit', granted: true },
      { headers: { 'x-cgui-grant-token': tokMsg.token } },
    );
    assert.equal(gr.status, 200, `前置: 电脑操控授权应 200: ${gr.text}`);
  } finally {
    ws.close();
  }
}

test('T01 [正常主路径·行为2] 2.1.358 CLI + 第三方压缩窗口动态设置层：argv 无 --settings、临时目录无设置文件、改经 stdin initialize 投递且互斥', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t01', {
    cliConfig: { version: '2.1.358 (Claude Code)', initMode: 'standard' },
  });
  try {
    const created = await inst.api('POST', '/api/custom-providers', {
      name: 'R313-ThirdParty-1M',
      type: 'anthropic',
      baseURL: 'http://127.0.0.1:19999',
      apiKey: 'r313-dummy-key',
      models: ['deepseek-chat'],
      defaultModel: 'deepseek-chat',
      contextWindow: 1_000_000,
    });
    assert.equal(created.status, 200, created.text);
    const sw = await inst.api('POST', '/api/provider/switch', { id: created.body.id });
    assert.equal(sw.status, 200, sw.text);

    const beforeTmpFiles = new Set(fs.readdirSync(inst.tmpDir));
    const sid = crypto.randomUUID();
    const res = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T01 third-party acw delivery check',
      permissionMode: 'default',
      model: 'deepseek-chat',
    });
    assert.equal(res.status, 200, `POST /api/chat 应返回 200: ${res.text}`);
    const sse = inst.openSse(res.body.pid);
    try {
      const doneEv = await sse.waitEvent((e) => e && e.type === 'done', 15_000);
      assert.ok(doneEv, 'SSE 流应正常结束');
    } finally {
      sse.close();
    }

    const logs = inst.readCliLogs();
    const sessionStart = logs.find((r) => r.kind === 'session_start' && r.sid === sid);
    assert.ok(sessionStart, '假 CLI 应记录会话启动');
    const initStdin = logs.find((r) => r.kind === 'stdin' && r.sid === sid && r.subtype === 'initialize');
    assert.ok(initStdin, '假 CLI 应收到 stdin initialize 控制请求');

    const argvHasSettings = hasFlag(sessionStart.argv, '--settings');
    const initJson = JSON.stringify(initStdin.request || {});
    const stdinHasSettings = /autoCompactWindow|CLAUDE_CODE_MAX_CONTEXT_TOKENS|1000000/.test(initJson);

    assert.equal(argvHasSettings, false, `达标 CLI(2.1.358) argv 不得出现 --settings，实际: ${JSON.stringify(sessionStart.argv)}`);
    assert.equal(stdinHasSettings, true, `动态设置层应经 stdin initialize 投递，实际 request: ${initJson.slice(0, 600)}`);
    assert.equal(argvHasSettings && stdinHasSettings, false, '同一会话绝不同时传递命令行 --settings 与 stdin 初始化设置字段');

    const newTmpJsonFiles = fs.readdirSync(inst.tmpDir).filter((f) => !beforeTmpFiles.has(f) && f.endsWith('.json'));
    assert.deepEqual(newTmpJsonFiles, [], `临时目录不应新建本次会话的临时设置文件，实际: ${JSON.stringify(newTmpJsonFiles)}`);
  } finally {
    await inst.stop();
  }
});

test('T02 [正常主路径与失败闭合·行为1] 2.1.358 CLI + 电脑操控外部 stdio MCP：argv 无 --mcp-config 与访问令牌、经 stdin 确认后 200 正常完结；未确认即 <4s 失败闭合返回 500 并强杀', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t02', {
    cliConfig: { version: '2.1.358 (Claude Code)', initMode: 'standard' },
    withFakeDriver: true,
  });
  try {
    await inst.trustWorkspaceViaApi(inst.ws);
    await enableFakeComputerUse(inst);

    // 子场景 A（正向成功）：假 CLI 正常确认 mcp_servers_applied: true → 200 且含 pid、SSE 正文与 result 正常收尾
    const sidOk = crypto.randomUUID();
    const okRes = await inst.api('POST', '/api/chat', {
      sessionId: sidOk,
      cwd: inst.ws,
      prompt: 'T02 cu mcp normal turn',
      permissionMode: 'default',
    });
    assert.equal(okRes.status, 200, `CLI 正常确认外部 MCP 时应返回 200，实际: ${okRes.status} ${okRes.text}`);
    assert.ok(okRes.body?.pid, `200 响应应包含 pid: ${okRes.text}`);
    const sse = inst.openSse(okRes.body.pid);
    try {
      const resultEv = await sse.waitEvent((e) => e && e.type === 'result', 15_000);
      assert.ok(resultEv, '正向场景 SSE 流应收到 result 终态事件');
      assert.equal(resultEv.is_error, false, `正向场景 result.is_error 应为 false: ${JSON.stringify(resultEv)}`);
      const doneEv = await sse.waitEvent((e) => e && e.type === 'done', 15_000);
      assert.ok(doneEv, '正向场景 SSE 流应正常 done 收尾');
      assert.equal(
        sse.events.some((e) => e?.type === 'assistant' && JSON.stringify(e).includes('R313_OK:T02 cu mcp normal turn')),
        true,
        `正向场景 SSE 流应收到模型正文响应，已收事件类型: ${JSON.stringify(sse.events.map((e) => e?.type))}`,
      );
    } finally {
      sse.close();
    }

    const okLogs = inst.readCliLogs();
    const okStart = okLogs.find((r) => r.kind === 'session_start' && r.sid === sidOk);
    assert.ok(okStart, '正向场景应记录达标 CLI 会话启动');
    const okArgvJoined = okStart.argv.join(' ');
    assert.equal(hasFlag(okStart.argv, '--mcp-config'), false, `正向场景 2.1.358 argv 不得出现 --mcp-config: ${okArgvJoined}`);
    assert.equal(okArgvJoined.includes('CCGUI_CU_ACCESS_TOKEN'), false, `正向场景 argv 不得泄露电脑操控访问令牌: ${okArgvJoined}`);
    const okInitStdin = okLogs.find((r) => r.kind === 'stdin' && r.sid === sidOk && r.subtype === 'initialize');
    assert.ok(okInitStdin, '正向场景应通过 stdin 发送 initialize 握手');
    const okInitStr = JSON.stringify(okInitStdin.request || {});
    assert.match(okInitStr, /ccgui-computer-use|ccgui-cu-access/, `正向场景 stdin initialize 应投递外部 MCP 配置: ${okInitStr.slice(0, 600)}`);

    // 子场景 B（未确认失败闭合）：假 CLI 未确认 mcp_servers_applied 且保活 → <4s 返回 500 CHAT_START_FAILED 并强杀
    inst.setCliConfig({ initMode: 'no_mcp_ack', keepAliveOnInitFail: true });
    const sid = crypto.randomUUID();
    const startedAt = Date.now();
    const res = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T02 cu mcp fail-closed check',
      permissionMode: 'default',
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(res.status, 500, `CLI 未确认外部 MCP 时必须失败闭合返回 500，实际: ${res.status} ${res.text}`);
    assert.equal(res.body?.ok, false);
    assert.equal(res.body?.code, 'CHAT_START_FAILED', `错误码应为 CHAT_START_FAILED，实际: ${res.text}`);
    assert.ok(elapsedMs < 4_000, `未确认外部 MCP 应在 4000ms 内快速失败闭合（远小于 15s 启动超时），实际耗时 ${elapsedMs}ms: ${res.text}`);
    const errMsg = String(res.body?.error || '');
    assert.match(
      errMsg,
      /(?:未确认|did not confirm)[\s\S]*(?:MCP|mcp_servers|电脑操控)|受控\s*MCP|外部\s*MCP/i,
      `body.error 应包含外部 MCP 安全校验失败原因关键词，实际: ${res.text}`,
    );
    assert.equal(
      errMsg.includes('进程在初始化完成前已退出'),
      false,
      `body.error 不得落回通用的「进程在初始化完成前已退出」，实际: ${res.text}`,
    );
    assert.equal(
      /超时|timed?\s*out/i.test(errMsg),
      false,
      `body.error 不得落回通用启动超时，实际: ${res.text}`,
    );

    const logs = inst.readCliLogs();
    const sessionStart = logs.find((r) => r.kind === 'session_start' && r.sid === sid);
    assert.ok(sessionStart, '应启动过达标 CLI 进程并执行初始化握手');
    const argvJoined = sessionStart.argv.join(' ');
    assert.equal(hasFlag(sessionStart.argv, '--mcp-config'), false, `2.1.358 argv 不得出现 --mcp-config: ${argvJoined}`);
    assert.equal(argvJoined.includes('CCGUI_CU_ACCESS_TOKEN'), false, `argv 不得泄露电脑操控访问令牌: ${argvJoined}`);

    const initStdin = logs.find((r) => r.kind === 'stdin' && r.sid === sid && r.subtype === 'initialize');
    assert.ok(initStdin, '应通过 stdin 发送 initialize 握手');
    const initStr = JSON.stringify(initStdin.request || {});
    assert.match(initStr, /ccgui-computer-use|ccgui-cu-access/, `stdin initialize 应投递受控外部 MCP 配置: ${initStr.slice(0, 600)}`);

    const exited = await waitFor(() => (!isProcessAlive(sessionStart.pid) ? true : null), 3_000, 50);
    assert.equal(exited, true, `忽略 stdin EOF 保活的假 CLI 子进程(${sessionStart.pid})应在收到 500 后短时间内被服务端主动中止退出`);
  } finally {
    await inst.stop();
  }
});

test('T03 [正常主路径与失败闭合·行为2] 2.1.358 CLI + .mcp.json 禁用名单安全设置层：argv 无 --settings、无临时文件、经 stdin 确认后 200 正常完结；未确认即 <4s 失败闭合返回 500 并强杀', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t03', {
    cliConfig: { version: '2.1.358 (Claude Code)', initMode: 'standard' },
  });
  try {
    // 写入未批准的 .mcp.json 服务器以触发禁用名单安全设置层
    fs.writeFileSync(path.join(inst.ws, '.mcp.json'), JSON.stringify({
      mcpServers: {
        'r313-blocked-proj-mcp': { type: 'stdio', command: 'node', args: ['-e', 'process.exit(0)'] },
      },
    }, null, 2));

    // 子场景 A（正向成功）：假 CLI 正常确认 settings_applied: true → 200、SSE 正常收尾、argv 无 --settings、无临时文件、stdin 携带禁用名单 settings
    const beforeTmpOk = new Set(fs.readdirSync(inst.tmpDir));
    const sidOk = crypto.randomUUID();
    const okRes = await inst.api('POST', '/api/chat', {
      sessionId: sidOk,
      cwd: inst.ws,
      prompt: 'T03 mcpjson disable list ok',
      permissionMode: 'default',
    });
    assert.equal(okRes.status, 200, `CLI 正常确认安全设置层时应返回 200，实际: ${okRes.status} ${okRes.text}`);
    assert.ok(okRes.body?.pid, `200 响应应包含 pid: ${okRes.text}`);
    const sse = inst.openSse(okRes.body.pid);
    try {
      const resultEv = await sse.waitEvent((e) => e && e.type === 'result', 15_000);
      assert.ok(resultEv, '正向场景 SSE 流应收到 result 终态事件');
      assert.equal(resultEv.is_error, false, `正向场景 result.is_error 应为 false: ${JSON.stringify(resultEv)}`);
      const doneEv = await sse.waitEvent((e) => e && e.type === 'done', 15_000);
      assert.ok(doneEv, '正向场景 SSE 流应正常 done 收尾');
      assert.equal(
        sse.events.some((e) => e?.type === 'assistant' && JSON.stringify(e).includes('R313_OK:T03 mcpjson disable list ok')),
        true,
        `正向场景 SSE 流应收到模型正文响应，已收事件类型: ${JSON.stringify(sse.events.map((e) => e?.type))}`,
      );
    } finally {
      sse.close();
    }

    const okLogs = inst.readCliLogs();
    const okStart = okLogs.find((r) => r.kind === 'session_start' && r.sid === sidOk);
    assert.ok(okStart, '正向场景应记录达标 CLI 启动');
    assert.equal(hasFlag(okStart.argv, '--settings'), false, `正向场景 2.1.358 argv 不得出现 --settings: ${JSON.stringify(okStart.argv)}`);
    const newTmpJsonOk = fs.readdirSync(inst.tmpDir).filter((f) => !beforeTmpOk.has(f) && f.endsWith('.json'));
    assert.deepEqual(newTmpJsonOk, [], `正向场景临时目录不应新建会话临时设置文件: ${JSON.stringify(newTmpJsonOk)}`);
    const okInitStdin = okLogs.find((r) => r.kind === 'stdin' && r.sid === sidOk && r.subtype === 'initialize');
    assert.ok(okInitStdin, '正向场景应通过 stdin 发送 initialize 握手');
    assert.ok(okInitStdin.request?.settings && typeof okInitStdin.request.settings === 'object', `正向场景 stdin initialize 应携带 settings 对象: ${JSON.stringify(okInitStdin.request || {})}`);
    assert.match(JSON.stringify(okInitStdin.request.settings), /r313-blocked-proj-mcp/, '正向场景 stdin initialize.settings 应携带 .mcp.json 禁用名单');

    // 子场景 B（未确认失败闭合）：假 CLI 未确认 settings_applied 且保活 → <4s 返回 500 CHAT_START_FAILED 并强杀
    inst.setCliConfig({ initMode: 'no_settings_ack', keepAliveOnInitFail: true });
    const beforeTmpFiles = new Set(fs.readdirSync(inst.tmpDir));
    const sid = crypto.randomUUID();
    const startedAt = Date.now();
    const res = await inst.api('POST', '/api/chat', {
      sessionId: sid,
      cwd: inst.ws,
      prompt: 'T03 mcpjson disable list fail-closed',
      permissionMode: 'default',
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(res.status, 500, `CLI 未确认安全设置层时必须失败闭合返回 500，实际: ${res.status} ${res.text}`);
    assert.equal(res.body?.ok, false);
    assert.equal(res.body?.code, 'CHAT_START_FAILED', `错误码应为 CHAT_START_FAILED，实际: ${res.text}`);
    assert.ok(elapsedMs < 4_000, `未确认安全设置层应在 4000ms 内快速失败闭合（远小于 15s 启动超时），实际耗时 ${elapsedMs}ms: ${res.text}`);
    const errMsg = String(res.body?.error || '');
    assert.match(
      errMsg,
      /(?:未确认|did not confirm)[\s\S]*(?:设置|settings)|安全设置|设置层|settings_applied/i,
      `body.error 应包含安全设置层校验失败原因关键词，实际: ${res.text}`,
    );
    assert.equal(
      errMsg.includes('进程在初始化完成前已退出'),
      false,
      `body.error 不得落回通用的「进程在初始化完成前已退出」，实际: ${res.text}`,
    );
    assert.equal(
      /超时|timed?\s*out/i.test(errMsg),
      false,
      `body.error 不得落回通用启动超时，实际: ${res.text}`,
    );

    const logs = inst.readCliLogs();
    const sessionStart = logs.find((r) => r.kind === 'session_start' && r.sid === sid);
    assert.ok(sessionStart, '应启动过达标 CLI 并执行初始化握手');
    assert.equal(hasFlag(sessionStart.argv, '--settings'), false, `2.1.358 argv 不得出现 --settings: ${JSON.stringify(sessionStart.argv)}`);

    const newTmpJsonFiles = fs.readdirSync(inst.tmpDir).filter((f) => !beforeTmpFiles.has(f) && f.endsWith('.json'));
    assert.deepEqual(newTmpJsonFiles, [], `临时目录不应产生会话临时设置文件: ${JSON.stringify(newTmpJsonFiles)}`);

    const initStdin = logs.find((r) => r.kind === 'stdin' && r.sid === sid && r.subtype === 'initialize');
    assert.ok(initStdin, '应通过 stdin 发送 initialize 握手');
    assert.match(JSON.stringify(initStdin.request || {}), /r313-blocked-proj-mcp/, 'stdin initialize 应携带 .mcp.json 禁用名单');

    const exited = await waitFor(() => (!isProcessAlive(sessionStart.pid) ? true : null), 3_000, 50);
    assert.equal(exited, true, `忽略 stdin EOF 保活的假 CLI 子进程(${sessionStart.pid})应在收到 500 后短时间内被服务端主动中止退出`);
  } finally {
    await inst.stop();
  }
});

test('T04 [兼容回退与错误路径·行为3/4] 低版本 CLI(<2.1.326) 自动回退命令行/临时文件启动成功；临时目录不可写时安全策略失败闭合返回 500 且不启动 CLI', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t04', {
    cliConfig: { version: '2.1.320 (Claude Code)', initMode: 'standard' },
    withFakeDriver: true,
  });
  try {
    await inst.trustWorkspaceViaApi(inst.ws);
    await enableFakeComputerUse(inst);
    fs.writeFileSync(path.join(inst.ws, '.mcp.json'), JSON.stringify({
      mcpServers: {
        'r313-legacy-blocked': { type: 'stdio', command: 'node', args: ['-e', 'process.exit(0)'] },
      },
    }, null, 2));

    // 阶段 A（行为 3）：低版本 CLI 自动回退至 --mcp-config + --settings 临时文件，会话成功初始化完成
    const sidOk = crypto.randomUUID();
    const okRes = await inst.api('POST', '/api/chat', {
      sessionId: sidOk,
      cwd: inst.ws,
      prompt: 'T04 legacy fallback turn',
      permissionMode: 'default',
    });
    assert.equal(okRes.status, 200, `低版本 CLI(<2.1.326) 自动回退应正常启动返回 200: ${okRes.text}`);
    const sse = inst.openSse(okRes.body.pid);
    try {
      const resultEv = await sse.waitEvent((e) => e && (e.type === 'result' || e.type === 'done'), 15_000);
      assert.ok(resultEv, '低版本 CLI 回退回合应正常完成');
    } finally {
      sse.close();
    }

    const startRec = inst.readCliLogs().find((r) => r.kind === 'session_start' && r.sid === sidOk);
    assert.ok(startRec, '应记录低版本 CLI 启动');
    assert.equal(hasFlag(startRec.argv, '--mcp-config'), true, `低版本 CLI 应回退使用 --mcp-config: ${JSON.stringify(startRec.argv)}`);
    assert.equal(hasFlag(startRec.argv, '--settings'), true, `低版本 CLI 应回退使用 --settings: ${JSON.stringify(startRec.argv)}`);
  } finally {
    await inst.stop();
  }

  // 阶段 B（行为 4）：低版本 CLI 走临时文件回退但临时目录不可写 → 失败闭合 500 CHAT_START_FAILED、不启动 CLI、无残缺文件
  const useReadonlyDir = process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0);
  const instFail = await createIsolatedServer('t04b', {
    cliConfig: { version: '2.1.320 (Claude Code)', initMode: 'standard' },
  });
  let blockerFile = null;
  try {
    await instFail.trustWorkspaceViaApi(instFail.ws);
    fs.writeFileSync(path.join(instFail.ws, '.mcp.json'), JSON.stringify({
      mcpServers: {
        'r313-unwritable-blocked': { type: 'stdio', command: 'node', args: ['-e', 'process.exit(0)'] },
      },
    }, null, 2));

    let targetInst = instFail;
    if (useReadonlyDir) {
      fs.chmodSync(instFail.tmpDir, 0o555);
    } else {
      // Windows / root 回退：把 TMP/TEMP/TMPDIR 指向已存在的普通文件，使写临时设置文件必然失败
      await instFail.stop();
      const baseTmp = fs.realpathSync(fs.mkdtempSync(path.join(path.dirname(instFail.tmp), 'r313-t04file-')));
      blockerFile = path.join(baseTmp, 'not-a-dir');
      fs.writeFileSync(blockerFile, 'file-blocker');
      targetInst = await createIsolatedServer('t04w', {
        cliConfig: { version: '2.1.320 (Claude Code)', initMode: 'standard' },
        extraEnv: { TMPDIR: blockerFile, TEMP: blockerFile, TMP: blockerFile },
      });
      await targetInst.trustWorkspaceViaApi(targetInst.ws);
      fs.writeFileSync(path.join(targetInst.ws, '.mcp.json'), JSON.stringify({
        mcpServers: {
          'r313-unwritable-blocked': { type: 'stdio', command: 'node', args: ['-e', 'process.exit(0)'] },
        },
      }, null, 2));
    }

    try {
      targetInst.clearCliLogs();
      const sidFail = crypto.randomUUID();
      const failRes = await targetInst.api('POST', '/api/chat', {
        sessionId: sidFail,
        cwd: targetInst.ws,
        prompt: 'T04 unwritable tmpdir fail-closed',
        permissionMode: 'default',
      });
      assert.equal(failRes.status, 500, `临时文件写盘失败应返回 500，实际: ${failRes.status} ${failRes.text}`);
      assert.equal(failRes.body?.ok, false);
      assert.equal(failRes.body?.code, 'CHAT_START_FAILED', `错误码应为 CHAT_START_FAILED: ${failRes.text}`);

      const spawned = targetInst.readCliLogs().filter((r) => r.kind === 'session_start' && r.sid === sidFail);
      assert.equal(spawned.length, 0, '写盘失败闭合时绝不应启动 CLI 进程');
      if (useReadonlyDir) {
        const leftover = fs.readdirSync(targetInst.tmpDir).filter((f) => f.endsWith('.json'));
        assert.deepEqual(leftover, [], `不可写临时目录不应残留任何残缺设置文件: ${JSON.stringify(leftover)}`);
      }
    } finally {
      if (useReadonlyDir) {
        try { fs.chmodSync(targetInst.tmpDir, 0o755); } catch {}
      }
      if (targetInst !== instFail) await targetInst.stop();
    }
  } finally {
    if (useReadonlyDir) {
      try { fs.chmodSync(instFail.tmpDir, 0o755); } catch {}
    }
    await instFail.stop().catch(() => {});
    if (blockerFile) {
      fs.rmSync(path.dirname(blockerFile), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test('T05 [反向用例·行为5] 2.1.358 CLI 原生目录探测 GET /api/slash-commands：正常返回且 argv 无 --settings、stderr 无废弃警告', { skip: WIN_SDK_FAKE_CLI_SKIP }, async () => {
  const inst = await createIsolatedServer('t05', {
    cliConfig: { version: '2.1.358 (Claude Code)', initMode: 'standard' },
  });
  try {
    inst.clearCliLogs();
    const res = await inst.api('GET', `/api/slash-commands?cwd=${encodeURIComponent(inst.ws)}`);
    assert.equal(res.status, 200, `原生探测应返回 200: ${res.text}`);
    assert.equal(Array.isArray(res.body?.commands), true, '应返回 commands 数组');

    const probeStart = inst.readCliLogs().find((r) => r.kind === 'session_start');
    assert.ok(probeStart, '原生目录探测应调用 CLI 探测会话');
    assert.equal(hasFlag(probeStart.argv, '--settings'), false, `原生探测 argv 不应含 --settings: ${JSON.stringify(probeStart.argv)}`);
    assert.equal(
      inst.getStderr().includes('CLAUDE_SDK_SETTINGS_ARGV_DEPRECATED'),
      false,
      `服务端 stderr 不得出现 CLAUDE_SDK_SETTINGS_ARGV_DEPRECATED 警告:\n${inst.getStderr()}`,
    );
  } finally {
    await inst.stop();
  }
});

test('T06 [正常主路径与冲突·行为6/7] 2.1.358 CLI POST/PUT /api/mcp 走 add-json - + stdin、argv 零密钥、非法头 warning 不泄值、同名 409', async () => {
  const inst = await createIsolatedServer('t06', {
    mcpOnly: true,
    cliConfig: { version: '2.1.358 (Claude Code)', supportAddJsonStdin: true },
  });
  try {
    const stdioSecret = 'sk-stdio-secret-9988';
    const httpToken = 'Bearer tok-http-7766';
    const badHeaderVal = 'bad-header-secret-5544';
    const updatedSecret = 'sk-updated-secret-4433';

    // 1) POST 新增 stdio 服务器（含带空格参数与敏感 env）
    inst.clearCliLogs();
    const addStdio = await inst.api('POST', '/api/mcp', {
      name: 'srv-stdio',
      scope: 'user',
      transport: 'stdio',
      commandLine: 'node -e "console.log(1)" "arg with space"',
      env: { API_SECRET: stdioSecret },
    });
    assert.equal(addStdio.status, 200, `POST stdio 应 200: ${addStdio.text}`);
    const stdioCall = inst.readCliLogs().find((r) => r.kind === 'mcp' && r.sub === 'add-json');
    assert.ok(stdioCall, `应调用 mcp add-json，实际日志: ${JSON.stringify(inst.readCliLogs())}`);
    assert.equal(stdioCall.argv[stdioCall.argv.length - 1], '-', `应以 '-' 结尾从 stdin 读入: ${JSON.stringify(stdioCall.argv)}`);
    assert.equal(stdioCall.argv.join(' ').includes(stdioSecret), false, 'argv 中绝不得出现环境变量密钥');
    const stdioPayload = JSON.parse(stdioCall.stdin);
    assert.equal(stdioPayload.command, 'node');
    assert.deepEqual(stdioPayload.args, ['-e', 'console.log(1)', 'arg with space']);
    assert.equal(stdioPayload.env?.API_SECRET, stdioSecret);

    // 2) POST 新增 http 服务器（含合法 Authorization 与非法头键）
    inst.clearCliLogs();
    const addHttp = await inst.api('POST', '/api/mcp', {
      name: 'srv-http',
      scope: 'user',
      transport: 'http',
      url: 'https://example.invalid/mcp',
      headers: { Authorization: httpToken, 'Bad Header!': badHeaderVal },
    });
    assert.equal(addHttp.status, 200, `POST http 应 200: ${addHttp.text}`);
    assert.ok(addHttp.body?.warning, `非法请求头键应通过 warning 返回提示: ${addHttp.text}`);
    assert.match(String(addHttp.body.warning), /Bad Header!/);
    assert.equal(addHttp.text.includes(badHeaderVal), false, 'warning 响应中不得泄露非法请求头的值');

    const httpCall = inst.readCliLogs().find((r) => r.kind === 'mcp' && r.sub === 'add-json');
    assert.ok(httpCall, 'HTTP 新增应调用 mcp add-json -');
    assert.equal(httpCall.argv[httpCall.argv.length - 1], '-');
    assert.equal(httpCall.argv.join(' ').includes(httpToken), false, 'argv 不得出现 HTTP 请求头令牌');
    assert.equal(httpCall.argv.join(' ').includes(badHeaderVal), false, 'argv 不得出现非法请求头值');
    const httpPayload = JSON.parse(httpCall.stdin);
    assert.equal(httpPayload.url, 'https://example.invalid/mcp');
    assert.equal(httpPayload.headers?.Authorization, httpToken);
    assert.equal(Object.prototype.hasOwnProperty.call(httpPayload.headers || {}, 'Bad Header!'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(httpPayload, 'env'), false, 'HTTP 条目不应附带无效的 env 字段');

    // 3) PUT 编辑保存同样走 add-json - 且 argv 零密钥
    inst.clearCliLogs();
    const editRes = await inst.api('PUT', '/api/mcp/srv-stdio/config', {
      name: 'srv-stdio',
      scope: 'user',
      transport: 'stdio',
      commandLine: 'node -e "console.log(2)" "space arg 2"',
      env: { API_SECRET: updatedSecret },
    });
    assert.equal(editRes.status, 200, `PUT config 应 200: ${editRes.text}`);
    const editCall = inst.readCliLogs().find((r) => r.kind === 'mcp' && r.sub === 'add-json');
    assert.ok(editCall, '编辑保存应调用 mcp add-json -');
    assert.equal(editCall.argv[editCall.argv.length - 1], '-');
    assert.equal(editCall.argv.join(' ').includes(updatedSecret), false, '编辑时 argv 不得出现新密钥');
    assert.equal(JSON.parse(editCall.stdin).env?.API_SECRET, updatedSecret);

    // 4) 同名新增与改名冲突返回 409，且不覆盖/不删除原配置
    const dupPost = await inst.api('POST', '/api/mcp', {
      name: 'srv-stdio',
      scope: 'user',
      transport: 'stdio',
      commandLine: 'node -e "overwrite"',
    });
    assert.equal(dupPost.status, 409, `重名 POST 应 409: ${dupPost.text}`);

    const dupRename = await inst.api('PUT', '/api/mcp/srv-stdio/config', {
      name: 'srv-http',
      scope: 'user',
      transport: 'stdio',
      commandLine: 'node -e "hijack"',
    });
    assert.equal(dupRename.status, 409, `改名目标已占用应 409: ${dupRename.text}`);

    const saved = JSON.parse(fs.readFileSync(path.join(inst.home, '.claude.json'), 'utf8'));
    assert.equal(saved.mcpServers['srv-stdio']?.env?.API_SECRET, updatedSecret, '冲突后原 srv-stdio 应完好保留');
    assert.equal(saved.mcpServers['srv-http']?.url, 'https://example.invalid/mcp', '冲突后目标 srv-http 应完好保留');
  } finally {
    await inst.stop();
  }
});

test('T07 [边界与往返·行为8] MCP disable/enable 往返（含带空格参数与无 raw 旧版禁用条目）走 stdin 无损还原；404 与禁用文件损坏 409', async () => {
  const origEntry = {
    type: 'stdio',
    command: 'node',
    args: ['-e', 'console.log(1)', 'dir with space/run.js'],
    env: { ROUNDTRIP_SECRET: 'rt-secret-1122' },
  };
  const inst = await createIsolatedServer('t07', {
    mcpOnly: true,
    cliConfig: { version: '2.1.358 (Claude Code)', supportAddJsonStdin: true },
    initialClaudeJson: {
      hasCompletedOnboarding: true,
      mcpServers: { 'rt-srv': origEntry },
      projects: {},
    },
  });
  try {
    // 1) 禁用再启用往返
    const dis = await inst.api('PUT', '/api/mcp/rt-srv/disable');
    assert.equal(dis.status, 200, `disable 应 200: ${dis.text}`);

    inst.clearCliLogs();
    const ena = await inst.api('PUT', '/api/mcp/rt-srv/enable');
    assert.equal(ena.status, 200, `enable 应 200: ${ena.text}`);

    const enaCall = inst.readCliLogs().find((r) => r.kind === 'mcp' && r.sub === 'add-json');
    assert.ok(enaCall, `enable 应调用 mcp add-json -: ${JSON.stringify(inst.readCliLogs())}`);
    assert.equal(enaCall.argv[enaCall.argv.length - 1], '-');
    assert.equal(enaCall.argv.join(' ').includes('rt-secret-1122'), false, 'enable argv 不得含密钥');
    const afterRt = JSON.parse(fs.readFileSync(path.join(inst.home, '.claude.json'), 'utf8'));
    assert.deepEqual(afterRt.mcpServers['rt-srv'], origEntry, '往返后配置条目与参数数组应深度一致');

    // 2) 无 raw 副本的旧版 stdio / http 禁用条目启用
    const disabledFile = path.join(inst.home, '.claude', 'gui', 'disabled-mcp.json');
    fs.mkdirSync(path.dirname(disabledFile), { recursive: true });
    fs.writeFileSync(disabledFile, JSON.stringify({
      'legacy-stdio': {
        name: 'legacy-stdio',
        transport: 'stdio',
        scope: 'user',
        command: 'node',
        args: ['-e', '1', 'two words arg'],
        env: { LEGACY_SECRET: 'legacy-sec-3344' },
      },
      'legacy-http': {
        name: 'legacy-http',
        transport: 'http',
        scope: 'user',
        url: 'https://example.invalid/legacy',
        headers: { Authorization: 'Bearer legacy-tok-5566' },
      },
    }, null, 2));

    inst.clearCliLogs();
    const enaLegacyStdio = await inst.api('PUT', '/api/mcp/legacy-stdio/enable');
    assert.equal(enaLegacyStdio.status, 200, `旧版 stdio enable 应 200: ${enaLegacyStdio.text}`);
    const lsCall = inst.readCliLogs().find((r) => r.kind === 'mcp' && r.sub === 'add-json');
    assert.ok(lsCall && lsCall.argv[lsCall.argv.length - 1] === '-', '旧版 stdio enable 应走 stdin');
    assert.equal(lsCall.argv.join(' ').includes('legacy-sec-3344'), false);

    inst.clearCliLogs();
    const enaLegacyHttp = await inst.api('PUT', '/api/mcp/legacy-http/enable');
    assert.equal(enaLegacyHttp.status, 200, `旧版 http enable 应 200: ${enaLegacyHttp.text}`);
    const lhCall = inst.readCliLogs().find((r) => r.kind === 'mcp' && r.sub === 'add-json');
    assert.ok(lhCall && lhCall.argv[lhCall.argv.length - 1] === '-', '旧版 http enable 应走 stdin');
    assert.equal(lhCall.argv.join(' ').includes('legacy-tok-5566'), false);

    const cj = JSON.parse(fs.readFileSync(path.join(inst.home, '.claude.json'), 'utf8'));
    assert.deepEqual(cj.mcpServers['legacy-stdio']?.args, ['-e', '1', 'two words arg'], '旧版 stdio 带空格参数不被拆碎');
    assert.equal(cj.mcpServers['legacy-http']?.url, 'https://example.invalid/legacy');
    assert.equal(Object.prototype.hasOwnProperty.call(cj.mcpServers['legacy-http'] || {}, 'env'), false, '旧版 http 启用后不含无效 env');

    // 3) 404 错误契约
    const notDisabled = await inst.api('PUT', '/api/mcp/not-in-disabled/enable');
    assert.equal(notDisabled.status, 404);
    assert.equal(notDisabled.body?.error, 'Server not found in disabled list');

    const notFound = await inst.api('PUT', '/api/mcp/no-such-server/disable');
    assert.equal(notFound.status, 404);
    assert.equal(notFound.body?.error, 'Server not found');

    // 4) 禁用记录文件损坏 → 409，原文件逐字节不变，不执行 mcp remove
    const corruptedBytes = Buffer.from('{corrupted-disabled-json', 'utf8');
    fs.writeFileSync(disabledFile, corruptedBytes);
    inst.clearCliLogs();
    const badDis = await inst.api('PUT', '/api/mcp/rt-srv/disable');
    assert.equal(badDis.status, 409, `禁用文件损坏时 disable 应返回 409: ${badDis.text}`);
    assert.ok(badDis.body?.code, '409 响应应含 code');
    assert.ok(badDis.body?.file, '409 响应应含 file');
    assert.equal(Buffer.compare(fs.readFileSync(disabledFile), corruptedBytes), 0, '损坏的原禁用文件应逐字节不变');
    const removeCalls = inst.readCliLogs().filter((r) => r.kind === 'mcp' && r.sub === 'remove');
    assert.equal(removeCalls.length, 0, '禁用文件损坏时绝不得执行 mcp remove');
  } finally {
    await inst.stop();
  }
});

test('T08 [安全边界与回退脱敏·行为7/8/9] 非法名称/作用域 400 零执行；旧 CLI 自动回退 200；CLI 失败 500 脱敏 [REDACTED] 且保留禁用条目', async () => {
  const inst = await createIsolatedServer('t08', {
    mcpOnly: true,
    cliConfig: { version: '2.1.320 (Claude Code)', supportAddJsonStdin: false },
  });
  try {
    // 1) 非法名称全部返回 400 且不执行 CLI
    const badNames = ['-dash', '--help', 'bad"quote', 'a&b', 'a|b', 'a<b', 'a>b', 'a^b', 'a%b', 'a!b', 'ctrl\x07x', 'line\nbreak'];
    inst.clearCliLogs();
    for (const bad of badNames) {
      const rPost = await inst.api('POST', '/api/mcp', {
        name: bad,
        scope: 'user',
        transport: 'stdio',
        commandLine: 'node -e 1',
      });
      assert.equal(rPost.status, 400, `POST 非法名称 ${JSON.stringify(bad)} 应返回 400，实际: ${rPost.status} ${rPost.text}`);

      const rPutPath = await inst.api('PUT', `/api/mcp/${encodeURIComponent(bad)}/config`, {
        name: bad,
        scope: 'user',
        transport: 'stdio',
        commandLine: 'node -e 1',
      });
      assert.equal(rPutPath.status, 400, `PUT config 非法路径名称 ${JSON.stringify(bad)} 应返回 400，实际: ${rPutPath.status} ${rPutPath.text}`);

      const rPutBody = await inst.api('PUT', '/api/mcp/valid-srv/config', {
        name: bad,
        scope: 'user',
        transport: 'stdio',
        commandLine: 'node -e 1',
      });
      assert.equal(rPutBody.status, 400, `PUT config 非法目标名称 ${JSON.stringify(bad)} 应返回 400，实际: ${rPutBody.status} ${rPutBody.text}`);

      const rEna = await inst.api('PUT', `/api/mcp/${encodeURIComponent(bad)}/enable`);
      assert.equal(rEna.status, 400, `PUT enable 非法名称 ${JSON.stringify(bad)} 应返回 400，实际: ${rEna.status} ${rEna.text}`);
    }

    // 非法作用域与缺 URL 的旧版 HTTP 禁用条目 → 400 且不执行 CLI
    const disabledFile = path.join(inst.home, '.claude', 'gui', 'disabled-mcp.json');
    fs.mkdirSync(path.dirname(disabledFile), { recursive: true });
    fs.writeFileSync(disabledFile, JSON.stringify({
      'bad-scope': { name: 'bad-scope', transport: 'stdio', scope: 'evil_scope', command: 'node', args: ['-e', '1'] },
      'http-no-url': { name: 'http-no-url', transport: 'http', scope: 'user', url: '' },
      'fallback-ena': { name: 'fallback-ena', transport: 'stdio', scope: 'user', command: 'node', args: ['-e', '1'], env: { FB_KEY: 'fb-secret-2211' } },
      'fail-keep': { name: 'fail-keep', transport: 'http', scope: 'user', url: 'https://example.invalid/fail', headers: { Authorization: 'Bearer KeepSecretToken7788' } },
    }, null, 2));

    const rBadScope = await inst.api('PUT', '/api/mcp/bad-scope/enable');
    assert.equal(rBadScope.status, 400, `非法作用域应 400: ${rBadScope.text}`);
    const rNoUrl = await inst.api('PUT', '/api/mcp/http-no-url/enable');
    assert.equal(rNoUrl.status, 400, `旧版 HTTP 缺 URL 应 400: ${rNoUrl.text}`);

    const cliDuringReject = inst.readCliLogs().filter((r) => r.kind === 'mcp' || r.kind === 'mcp_help');
    assert.equal(cliDuringReject.length, 0, `400 校验拒绝期间不得调用 CLI，实际: ${JSON.stringify(cliDuringReject)}`);

    // 2) 不支持 add-json - 的旧版 CLI 自动回退传统方式并全部返回 200
    const rAdd = await inst.api('POST', '/api/mcp', {
      name: 'old-srv',
      scope: 'user',
      transport: 'stdio',
      commandLine: 'node -e 1',
      env: { OLD_KEY: 'old-secret-1234' },
    });
    assert.equal(rAdd.status, 200, `旧 CLI POST 自动回退应 200: ${rAdd.text}`);

    const rEdit = await inst.api('PUT', '/api/mcp/old-srv/config', {
      name: 'old-srv',
      scope: 'user',
      transport: 'stdio',
      commandLine: 'node -e 2',
      env: { OLD_KEY: 'old-secret-5678' },
    });
    assert.equal(rEdit.status, 200, `旧 CLI PUT config 自动回退应 200: ${rEdit.text}`);

    const rEnaOk = await inst.api('PUT', '/api/mcp/fallback-ena/enable');
    assert.equal(rEnaOk.status, 200, `旧 CLI PUT enable 自动回退应 200: ${rEnaOk.text}`);

    // 3) CLI 执行失败 → 500 错误文本与服务端日志脱敏（不含完整命令行与 >=4 字符凭据，含 [REDACTED]），且 enable 失败保留禁用条目
    const secretHdr = 'Bearer SecretHdrToken4321';
    inst.setCliConfig({ mcpForceFail: true });

    const failAdd = await inst.api('POST', '/api/mcp', {
      name: 'fail-srv',
      scope: 'user',
      transport: 'http',
      url: 'https://example.invalid/fail-add',
      headers: { Authorization: secretHdr },
    });
    assert.equal(failAdd.status, 500, `CLI 失败应返回 500: ${failAdd.text}`);
    assert.equal(failAdd.text.includes('SecretHdrToken4321'), false, `500 响应不得回泄请求头凭据: ${failAdd.text}`);
    assert.equal(failAdd.text.includes('https://example.invalid/fail-add') && failAdd.text.includes('mcp add'), false, `500 响应不得包含完整子进程命令行: ${failAdd.text}`);
    assert.match(failAdd.text, /\[REDACTED\]/, `500 响应应将凭据脱敏为 [REDACTED]: ${failAdd.text}`);

    const failEna = await inst.api('PUT', '/api/mcp/fail-keep/enable');
    assert.equal(failEna.status, 500, `enable CLI 失败应返回 500: ${failEna.text}`);
    assert.equal(failEna.text.includes('KeepSecretToken7788'), false, `enable 500 响应不得回泄凭据: ${failEna.text}`);
    const disabledAfterFail = JSON.parse(fs.readFileSync(disabledFile, 'utf8'));
    assert.ok(disabledAfterFail['fail-keep'], 'enable CLI 失败时必须保留禁用列表原条目不丢失');

    const srvStderr = inst.getStderr();
    assert.equal(srvStderr.includes('SecretHdrToken4321'), false, '服务端日志不得泄露请求头明文凭据');
    assert.equal(srvStderr.includes('KeepSecretToken7788'), false, '服务端日志不得泄露 enable 明文凭据');
  } finally {
    await inst.stop();
  }
});
