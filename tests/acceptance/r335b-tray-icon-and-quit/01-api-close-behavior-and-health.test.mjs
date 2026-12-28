// r335b-tray-icon-and-quit 纯黑盒后端 HTTP / WS 验收测试（T01–T07）
// 依据：.devflow/r335b-tray-icon-and-quit-接口.md（§1.1, §1.2, §5）
// 原则：零内部模块导入、零内部 mock、全量通过公开 HTTP / WebSocket 与持久化文件观测。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  WORKTREE,
  SERVER_ENTRY,
  CU_PRELOAD_URL,
  startIsolatedServer,
  httpRaw,
  findFreePort,
  releasePort,
  makeRunDir,
  rmDirSafe,
  recordPid,
  removePid,
  tunnelHeaders,
  tunnelLogin,
  setStrongTunnelPassword,
  openWs,
  waitFor,
  sleep,
  uniq,
  assertNoCacheHeaders,
} from './helpers.mjs';

const sharedSrv = await startIsolatedServer({ tag: 'api-main', enableFakeCloudflared: true });

after(async () => {
  await sharedSrv.stop();
});

function listCloseBehaviorTempFiles(guiDir) {
  if (!fs.existsSync(guiDir)) return [];
  return fs.readdirSync(guiDir).filter((name) => (
    name !== 'close-behavior.json'
    && (name.includes('close-behavior') || /\.tmp(\.|$)/i.test(name))
  ));
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

test('T01 [API·缺省、防缓存头、缺目录创建与重启持久化] GET 缺省 ask、PUT 自动建父目录原子落盘且重启保持一致', async () => {
  const srv = await startIsolatedServer({ tag: 't01-persist' });
  const runDir = srv.runDir;
  let restarted = null;
  try {
    // 1) 配置文件不存在时 GET 返回 ask、完整防缓存头且不自动落盘
    try { fs.rmSync(srv.closeBehaviorPath, { force: true }); } catch { /* 忽略 */ }
    const init = await srv.api('GET', '/api/prefs/close-behavior');
    assert.equal(init.status, 200, `缺省 GET 应返 200，实际 ${init.status}: ${init.text}`);
    assertNoCacheHeaders(init, 'T01 缺省 GET');
    assert.deepEqual(init.json, { behavior: 'ask' });
    assert.equal(fs.existsSync(srv.closeBehaviorPath), false, '缺省 GET 不得改写或新建配置文件');

    // 2) 父目录不存在时 PUT 自动创建并原子落盘，无临时文件残留
    fs.rmSync(srv.guiDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(srv.guiDir), false);

    const putMin = await srv.api('PUT', '/api/prefs/close-behavior', { behavior: 'minimize' });
    assert.equal(putMin.status, 200, `PUT minimize 应返 200，实际 ${putMin.status}: ${putMin.text}`);
    assert.deepEqual(putMin.json, { ok: true, behavior: 'minimize' });
    assert.equal(fs.existsSync(srv.closeBehaviorPath), true, 'PUT 成功后应落盘 close-behavior.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(srv.closeBehaviorPath, 'utf8')), { behavior: 'minimize' });
    assert.deepEqual(listCloseBehaviorTempFiles(srv.guiDir), [], '写盘后不得残留临时文件');

    // 3) 合法枚举依次切换并即时可读
    for (const next of ['quit', 'ask', 'minimize']) {
      const wr = await srv.api('PUT', '/api/prefs/close-behavior', { behavior: next });
      assert.equal(wr.status, 200, `PUT ${next} 应返 200，实际 ${wr.status}: ${wr.text}`);
      assert.deepEqual(wr.json, { ok: true, behavior: next });
      const rd = await srv.api('GET', '/api/prefs/close-behavior');
      assert.equal(rd.status, 200);
      assertNoCacheHeaders(rd, `T01 GET(${next})`);
      assert.deepEqual(rd.json, { behavior: next });
    }

    // 4) 同隔离 HOME 重启实例后仍准确读回持久化值
    await srv.stop({ cleanupDir: false });
    restarted = await startIsolatedServer({ tag: 't01-restarted', existingRunDir: runDir });
    const afterRestart = await restarted.api('GET', '/api/prefs/close-behavior');
    assert.equal(afterRestart.status, 200);
    assertNoCacheHeaders(afterRestart, 'T01 重启后 GET');
    assert.deepEqual(afterRestart.json, { behavior: 'minimize' });
  } finally {
    if (restarted) await restarted.stop({ cleanupDir: true });
    else await srv.stop({ cleanupDir: true });
  }
});

test('T02 [API·UTF-8 BOM 兼容与损坏/非对象/非法枚举回退] BOM 缩进准确读取，各类损坏文件回退 ask 且不改写原文件', async () => {
  fs.mkdirSync(sharedSrv.guiDir, { recursive: true });

  // 1) UTF-8 BOM + 空白缩进合法配置对象必须正确解析
  const bomQuit = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('  {\n    "behavior": "quit"\n  }\n', 'utf8'),
  ]);
  fs.writeFileSync(sharedSrv.closeBehaviorPath, bomQuit);
  const rdBomQuit = await sharedSrv.api('GET', '/api/prefs/close-behavior');
  assert.equal(rdBomQuit.status, 200);
  assertNoCacheHeaders(rdBomQuit, 'T02 BOM quit');
  assert.deepEqual(rdBomQuit.json, { behavior: 'quit' });

  const bomMin = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('{"behavior":"minimize"}', 'utf8'),
  ]);
  fs.writeFileSync(sharedSrv.closeBehaviorPath, bomMin);
  const rdBomMin = await sharedSrv.api('GET', '/api/prefs/close-behavior');
  assert.equal(rdBomMin.status, 200);
  assert.deepEqual(rdBomMin.json, { behavior: 'minimize' });

  // 2) 空文件、损坏 JSON、非纯对象与未知枚举均安全回退 ask 且严禁改写原文件
  const malformedSamples = [
    ['空文件', ''],
    ['纯空白', '   \n\t  '],
    ['损坏 JSON', '{"behavior": "quit"'],
    ['JSON 数组', '["quit"]'],
    ['JSON 字符串', '"quit"'],
    ['JSON 数字', '123'],
    ['JSON 布尔', 'true'],
    ['JSON null', 'null'],
    ['缺失 behavior 字段', '{}'],
    ['未知枚举 hide', '{"behavior":"hide"}'],
    ['大小写不匹配 QUIT', '{"behavior":"QUIT"}'],
    ['非字符串值', '{"behavior":123}'],
  ];

  for (const [label, raw] of malformedSamples) {
    const rawBuf = Buffer.from(raw, 'utf8');
    fs.writeFileSync(sharedSrv.closeBehaviorPath, rawBuf);
    const res = await sharedSrv.api('GET', '/api/prefs/close-behavior');
    assert.equal(res.status, 200, `${label}: GET 应安全返回 200，实际 ${res.status}: ${res.text}`);
    assertNoCacheHeaders(res, `T02 ${label}`);
    assert.deepEqual(res.json, { behavior: 'ask' }, `${label}: 应安全回退 ask`);
    const diskAfter = fs.readFileSync(sharedSrv.closeBehaviorPath);
    assert.equal(diskAfter.equals(rawBuf), true, `${label}: GET 回退时绝不可改写原文件`);
  }
});

test('T03 [API·非法 PUT 精确返 400 且保护既有配置] 缺字段/空串/大小写/未知枚举/非字符串/坏 JSON 均拦截', async () => {
  const seed = await sharedSrv.api('PUT', '/api/prefs/close-behavior', { behavior: 'minimize' });
  assert.equal(seed.status, 200);
  const beforeDisk = fs.readFileSync(sharedSrv.closeBehaviorPath);

  const invalidBodies = [
    ['空对象', {}],
    ['空字符串', { behavior: '' }],
    ['大写枚举 QUIT', { behavior: 'QUIT' }],
    ['混合大小写 Minimize', { behavior: 'Minimize' }],
    ['未知枚举 hide', { behavior: 'hide' }],
    ['未知枚举 close', { behavior: 'close' }],
    ['null 值', { behavior: null }],
    ['数值', { behavior: 1 }],
    ['布尔值', { behavior: true }],
    ['数组值', { behavior: ['quit'] }],
    ['顶层数组', ['quit']],
    ['损坏 JSON 字符串', '{"behavior":"quit"'],
  ];

  for (const [label, body] of invalidBodies) {
    const res = await sharedSrv.api('PUT', '/api/prefs/close-behavior', body, {
      'Content-Type': 'application/json',
    });
    assert.equal(res.status, 400, `${label}: 非法 PUT 必须返 400，实际 ${res.status}: ${res.text}`);
    assert.equal(typeof res.json?.error, 'string', `${label}: 400 响应须含 error 字段，实际 ${res.text}`);
    assert.ok(res.json.error.trim().length > 0, `${label}: error 文案不能为空`);
    const diskNow = fs.readFileSync(sharedSrv.closeBehaviorPath);
    assert.equal(diskNow.equals(beforeDisk), true, `${label}: 非法 PUT 不得破坏盘上已有合法配置`);
  }

  const verify = await sharedSrv.api('GET', '/api/prefs/close-behavior');
  assert.equal(verify.status, 200);
  assert.deepEqual(verify.json, { behavior: 'minimize' });
});

test('T04 [API·并发 PUT 原子落盘与写盘失败 500 保护] 16 路并发全 200 无损无残留；目录只读返 500 不毁原文件', async () => {
  // 1) 16 路并发连续 PUT 不产生文件占用或 rename 冲突，落盘合法且无临时残留
  const seq = ['ask', 'minimize', 'quit'];
  const tasks = Array.from({ length: 16 }, (_, idx) => (
    sharedSrv.api('PUT', '/api/prefs/close-behavior', { behavior: seq[idx % seq.length] })
  ));
  const results = await Promise.all(tasks);
  for (let i = 0; i < results.length; i += 1) {
    assert.equal(results[i].status, 200, `并发第 ${i + 1} 路 PUT 应返 200，实际 ${results[i].status}: ${results[i].text}`);
    assert.equal(results[i].json?.ok, true);
    assert.equal(results[i].json?.behavior, seq[i % seq.length]);
  }
  const diskParsed = JSON.parse(fs.readFileSync(sharedSrv.closeBehaviorPath, 'utf8'));
  assert.ok(['ask', 'minimize', 'quit'].includes(diskParsed.behavior), `并发后盘上值须为合法枚举，实际 ${JSON.stringify(diskParsed)}`);
  const rdAfter = await sharedSrv.api('GET', '/api/prefs/close-behavior');
  assert.equal(rdAfter.status, 200);
  assert.deepEqual(rdAfter.json, { behavior: diskParsed.behavior });
  assert.deepEqual(listCloseBehaviorTempFiles(sharedSrv.guiDir), [], '并发写入结束后不得残留临时文件');

  // 2) 磁盘写入失败返回 500 且保留原有合法配置、不残留临时文件
  const pin = await sharedSrv.api('PUT', '/api/prefs/close-behavior', { behavior: 'quit' });
  assert.equal(pin.status, 200);
  const originalBytes = fs.readFileSync(sharedSrv.closeBehaviorPath);

  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    fs.chmodSync(sharedSrv.guiDir, 0o500);
    try {
      const failWrite = await sharedSrv.api('PUT', '/api/prefs/close-behavior', { behavior: 'minimize' });
      assert.equal(failWrite.status, 500, `目录只读导致写盘失败应返 500，实际 ${failWrite.status}: ${failWrite.text}`);
      assert.equal(typeof failWrite.json?.error, 'string', `500 响应须含 error 字段，实际 ${failWrite.text}`);
      assert.ok(failWrite.json.error.trim().length > 0);
    } finally {
      fs.chmodSync(sharedSrv.guiDir, 0o700);
    }
    assert.equal(fs.readFileSync(sharedSrv.closeBehaviorPath).equals(originalBytes), true, '写盘失败后原有合法配置绝不可被破坏');
    assert.deepEqual(listCloseBehaviorTempFiles(sharedSrv.guiDir), [], '写盘失败后不得残留临时文件');
    const afterFail = await sharedSrv.api('GET', '/api/prefs/close-behavior');
    assert.deepEqual(afterFail.json, { behavior: 'quit' });
  }
});

test('T05 [安全·受控公网隧道权限边界] standard 与 readonly-approve 档拒绝 PUT /api/prefs/close-behavior 返回 403 TUNNEL_SCOPE_RESTRICTED', async () => {
  const STRONG_PWD = 'R335b!TunnelSec#2026';
  await setStrongTunnelPassword(sharedSrv, STRONG_PWD);
  const seed = await sharedSrv.api('PUT', '/api/prefs/close-behavior', { behavior: 'minimize' });
  assert.equal(seed.status, 200);

  try {
    for (const [profile, cfIp, slug] of [
      ['standard', '203.0.113.61', 'r335b-std'],
      ['readonly-approve', '203.0.113.62', 'r335b-ro'],
    ]) {
      await sharedSrv.api('POST', '/api/tunnel/emergency-stop').catch(() => {});
      sharedSrv.setFakeCfState({ slug });
      const started = await sharedSrv.api('POST', '/api/tunnel/start', { mode: 'quick', accessProfile: profile });
      assert.equal(started.status, 200, `启动隧道(${profile})应返 200，实际 ${started.status}: ${started.text}`);
      const host = started.json?.status?.hostname;
      assert.ok(host, `启动隧道(${profile})应返回 hostname`);

      const lg = await tunnelLogin(sharedSrv.port, host, STRONG_PWD, { cfIp });
      assert.equal(lg.status, 200, `隧道登录(${profile})应返 200，实际 ${lg.status}: ${lg.text}`);
      assert.ok(lg.cookie.pair, `隧道登录(${profile})应下发会话 Cookie`);

      const blocked = await httpRaw(sharedSrv.port, {
        method: 'PUT',
        path: '/api/prefs/close-behavior',
        body: { behavior: 'quit' },
        headers: {
          'Content-Type': 'application/json',
          ...tunnelHeaders(host, { cfIp, cookie: lg.cookie.pair }),
        },
      });
      assert.equal(blocked.status, 403, `${profile} 档 PUT /api/prefs/close-behavior 必须返 403，实际 ${blocked.status}: ${blocked.text}`);
      assert.equal(blocked.json?.code, 'TUNNEL_SCOPE_RESTRICTED', `${profile} 档必须返 code=TUNNEL_SCOPE_RESTRICTED，实际 ${blocked.text}`);

      const still = await sharedSrv.api('GET', '/api/prefs/close-behavior');
      assert.deepEqual(still.json, { behavior: 'minimize' }, `${profile} 拦截后盘上值不得被修改`);
    }
  } finally {
    await sharedSrv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

test('T06 [API·/api/health 扩展字段与兼容] 常规启动 managedByShell=false、托管启动 true，16 位单向指纹稳定且零敏感路径泄露', async () => {
  const srvNormalB = await startIsolatedServer({ tag: 't06-normal-b', managedByShell: false });
  const srvManaged = await startIsolatedServer({ tag: 't06-managed', managedByShell: true });
  try {
    const hA = await sharedSrv.api('GET', '/api/health');
    const hB = await srvNormalB.api('GET', '/api/health');
    const hM = await srvManaged.api('GET', '/api/health');

    for (const [label, res, expectedPort, expectedManaged] of [
      ['常规实例 A', hA, sharedSrv.port, false],
      ['常规实例 B', hB, srvNormalB.port, false],
      ['桌面托管实例', hM, srvManaged.port, true],
    ]) {
      assert.equal(res.status, 200, `${label} /api/health 应返 200`);
      const body = res.json;
      assert.equal(body?.ok, true, `${label} 须保留既有 ok: true`);
      assert.equal(typeof body?.app, 'string', `${label} 须保留既有 app 字段`);
      assert.ok(body.app.length > 0);
      assert.equal(typeof body?.version, 'string', `${label} 须保留既有 version 字段`);
      assert.ok(body.version.length > 0);
      assert.equal(Number(body?.port), expectedPort, `${label} 须保留既有 port=${expectedPort}，实际 ${JSON.stringify(body?.port)}`);
      assert.equal(typeof body?.localBuild, 'boolean', `${label} 须保留既有 localBuild 布尔字段`);
      assert.ok(body?.serverEpoch !== undefined && body?.serverEpoch !== null, `${label} 须保留既有 serverEpoch 字段`);

      assert.strictEqual(body?.managedByShell, expectedManaged, `${label} managedByShell 应严格为 ${expectedManaged}，实际 ${JSON.stringify(body?.managedByShell)}`);
      assert.equal(typeof body?.instanceFingerprint, 'string', `${label} instanceFingerprint 须为字符串`);
      assert.match(body.instanceFingerprint, /^[0-9a-f]{16}$/, `${label} instanceFingerprint 须为 16 位小写十六进制，实际 ${JSON.stringify(body.instanceFingerprint)}`);

      // 单向指纹与整段响应严禁泄露宿主机路径、工作树路径或隔离 HOME 路径
      const rawText = res.text;
      assert.equal(rawText.includes(WORKTREE), false, `${label} /api/health 响应不得包含工作树路径明文`);
      assert.equal(rawText.includes(sharedSrv.home), false, `${label} /api/health 响应不得包含 HOME 路径明文`);
      assert.equal(rawText.includes(srvNormalB.home), false, `${label} /api/health 响应不得包含临时目录明文`);
      const hostHome = os.homedir();
      if (hostHome && hostHome.length >= 6) {
        assert.equal(rawText.includes(hostHome), false, `${label} /api/health 响应不得包含宿主主目录路径明文`);
      }
    }

    // 同一安装副本在重启/不同端口/不同托管态下指纹稳定一致
    assert.equal(hB.json.instanceFingerprint, hA.json.instanceFingerprint, '同安装副本重启前后 instanceFingerprint 须稳定一致');
    assert.equal(hM.json.instanceFingerprint, hA.json.instanceFingerprint, '同安装副本桌面托管与常规启动 instanceFingerprint 须一致');
  } finally {
    await srvNormalB.stop();
    await srvManaged.stop();
  }
});

test('T07 [安全·子进程环境隔离契约] 桌面托管服务内置交互终端手动拉起的子服务 managedByShell 必须为 false', async () => {
  const parentSrv = await startIsolatedServer({ tag: 't07-parent-managed', managedByShell: true });
  const subRunDir = makeRunDir('t07-sub-term');
  const subPort = await findFreePort('127.0.0.1');
  const subOaPort = await findFreePort('127.0.0.1');
  const subAnPort = await findFreePort('127.0.0.1');
  const subGmPort = await findFreePort('127.0.0.1');
  const subPidFile = path.join(subRunDir, 'sub-server.pid');
  const subLogFile = path.join(subRunDir, 'sub-server.log');
  const subHome = path.join(subRunDir, 'home');
  let ws = null;
  let termOpened = null;
  let subPid = null;

  try {
    // 1) 前置断言：父服务自身确为桌面托管实例（managedByShell === true）
    const parentHealth = await parentSrv.api('GET', '/api/health');
    assert.equal(parentHealth.status, 200);
    assert.strictEqual(
      parentHealth.json?.managedByShell,
      true,
      `前置条件：桌面托管父服务 /api/health 的 managedByShell 应为 true，实际 ${JSON.stringify(parentHealth.json?.managedByShell)}`,
    );

    // 1.5) 托管模式下，窗口凭证严格落盘于隔离临时目录，且无凭证直连 /ws 必须被安全门禁拒绝（HTTP 401）
    const grantToken = await waitFor(() => {
      if (!fs.existsSync(parentSrv.panelTokenPath)) return null;
      const raw = fs.readFileSync(parentSrv.panelTokenPath, 'utf8').trim();
      if (!raw) return null;
      if (raw.startsWith('{')) {
        try {
          const parsed = JSON.parse(raw);
          return typeof parsed?.token === 'string' && parsed.token.trim() ? parsed.token.trim() : null;
        } catch {
          return null;
        }
      }
      return raw;
    }, 8_000, 100);
    assert.ok(grantToken, `托管父服务应在隔离目录生成窗口凭证 (${parentSrv.panelTokenPath})`);

    await assert.rejects(
      () => openWs(parentSrv.port),
      /HTTP 401/,
      '桌面托管模式下无凭证直连 /ws 应被安全门禁拒绝（HTTP 401）',
    );

    // 2) 通过公开 WS 协议携带隔离窗口凭证在托管父服务上打开内置交互终端（cwd 使用隔离家目录以满足终端目录安全门禁）
    ws = await openWs(parentSrv.port, {
      headers: { 'x-cgui-grant-token': grantToken },
    });
    const tid = `r335b-iso-${uniq()}`;
    ws.send({ type: 'term-open', id: tid, cols: 120, rows: 30, cwd: parentSrv.home });
    termOpened = await ws.next((m) => (m.type === 'term-opened' || m.type === 'term-error') && m.id === tid, 10_000);
    assert.equal(termOpened.type, 'term-opened', `内置终端应成功打开，实际收到: ${JSON.stringify(termOpened)}`);
    assert.ok(termOpened.generation, '内置终端应成功打开并返回 generation');

    // 3) 在内置终端中直接手动启动第二个本地服务（刻意不手动 unset 托管环境变量，验证子进程环境隔离）
    const launchCmd = [
      `HOME=${shellQuote(subHome)}`,
      `USERPROFILE=${shellQuote(subHome)}`,
      `CU_TEST_HOME=${shellQuote(subHome)}`,
      `TMPDIR=${shellQuote(path.join(subRunDir, 'tmp'))}`,
      `HOST=127.0.0.1`,
      `PORT=${subPort}`,
      `OPENAI_PROXY_PORT=${subOaPort}`,
      `ANTHROPIC_PROXY_PORT=${subAnPort}`,
      `CGUI_GEMINI_PROXY_PORT=${subGmPort}`,
      `CGUI_DISABLE_FILE_WATCHER=1`,
      `CGUI_OPEN_BROWSER=0`,
      `DISABLE_AUTOUPDATER=1`,
      `${shellQuote(process.execPath)} --import ${shellQuote(CU_PRELOAD_URL)} ${shellQuote(SERVER_ENTRY)} > ${shellQuote(subLogFile)} 2>&1 & echo $! > ${shellQuote(subPidFile)}`,
    ].join(' ');

    ws.send({ type: 'term-in', id: tid, generation: termOpened.generation, data: `${launchCmd}\n` });

    // 等待子服务 PID 文件写入并登记精准回收
    const pidReady = await waitFor(() => {
      if (!fs.existsSync(subPidFile)) return null;
      const n = Number(fs.readFileSync(subPidFile, 'utf8').trim());
      return Number.isInteger(n) && n > 1 ? n : null;
    }, 10_000, 100);
    assert.ok(pidReady, '内置终端应成功启动子后台服务并记录 PID');
    subPid = pidReady;
    recordPid('t07-sub-server', subPid);

    // 等待子服务健康端点就绪
    const subHealth = await waitFor(async () => {
      try {
        const res = await httpRaw(subPort, { method: 'GET', path: '/api/health', timeoutMs: 1200 });
        return res.status === 200 ? res : null;
      } catch {
        return null;
      }
    }, 20_000, 150);
    assert.ok(subHealth, `内置终端启动的子服务 (:${subPort}) 应在超时内就绪，日志：${fs.existsSync(subLogFile) ? fs.readFileSync(subLogFile, 'utf8').slice(-800) : ''}`);

    // 4) 核心契约断言：内置终端派生的手动本地服务绝不可继承桌面托管标识
    assert.strictEqual(
      subHealth.json?.managedByShell,
      false,
      `内置终端手动启动的服务 managedByShell 必须为 false，实际 ${JSON.stringify(subHealth.json?.managedByShell)}`,
    );
    assert.equal(
      subHealth.json?.instanceFingerprint,
      parentHealth.json?.instanceFingerprint,
      '同一安装副本下子服务 instanceFingerprint 应与父服务一致',
    );
  } finally {
    if (subPid) {
      try { process.kill(subPid, 'SIGTERM'); } catch { /* 已退出 */ }
      await sleep(300);
      try { process.kill(subPid, 'SIGKILL'); } catch { /* 已退出 */ }
      removePid(subPid);
    }
    if (ws && termOpened) {
      try { ws.send({ type: 'term-close', id: termOpened.id, generation: termOpened.generation }); } catch { /* 忽略 */ }
      await sleep(150);
    }
    if (ws) ws.close();
    releasePort(subPort);
    releasePort(subOaPort);
    releasePort(subAnPort);
    releasePort(subGmPort);
    rmDirSafe(subRunDir);
    await parentSrv.stop();
  }
});
