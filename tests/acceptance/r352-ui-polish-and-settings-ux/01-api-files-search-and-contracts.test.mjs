// r352-ui-polish-and-settings-ux 纯黑盒 API 验收（T01–T03）
// 覆盖：B18 / B22 / B36 / B37 / B41 / B45 / B46 / B47 / B49 / B52 / B54 / B55 及 §2 错误/权限/降级契约
// 零内部模块导入，零内部层 Mock；独立临时 HOME + 槽位 1 端口段 6711–6739
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, before, after } from 'node:test';
import {
  startIsolatedServer,
  httpRaw,
  makeSolidPng,
  makeSvg,
  newUuid,
  runGit,
} from './helpers/harness.mjs';

let srv;
let wsMany;
let wsSpace;

before(async () => {
  srv = await startIsolatedServer({
    tag: 'r352-api',
    enableFakeCloudflared: true,
    initialSettings: { model: 'claude-sonnet-4-6', env: {} },
    initialMcpServers: {
      'r352-demo-mcp': {
        command: 'echo',
        args: ['ok'],
        env: { MCP_SECRET_TOKEN: 'R352_MCP_SECRET_DO_NOT_LEAK' },
      },
    },
  });

  // 造 75 个文件用于测试 GET /api/files/search 默认上限 50 与 limit 扩展契约
  wsMany = srv.createWorkspace('r352-search-ws', { initGit: true, inHome: true });
  const batchDir = path.join(wsMany.cwd, 'files');
  fs.mkdirSync(batchDir, { recursive: true });
  for (let i = 1; i <= 75; i += 1) {
    fs.writeFileSync(path.join(batchDir, `item-${String(i).padStart(3, '0')}.ts`), `export const n = ${i};\n`);
  }
  fs.writeFileSync(path.join(wsMany.cwd, 'Dockerfile'), 'FROM node:22-alpine\n');

  // 含中文与空格的跨平台工作区
  wsSpace = srv.createWorkspace('工作区 空格 R352', { initGit: true, inHome: true, exactName: true });
  fs.mkdirSync(path.join(wsSpace.cwd, '资源 目录'), { recursive: true });
});

after(async () => {
  if (srv) await srv.stop();
});

test('T01 [B41 / B37 / §2.7–2.8] GET /api/files/search limit 边界兼容矩阵、并发幂等、公网敏感目录 403 与非法 ADS 冒号拦截', async () => {
  const cwdParam = `cwd=${encodeURIComponent(wsMany.cwd)}`;

  // 1) 省略 limit：保持默认上限 50 且响应仅含 { files }，不含 truncated 字段（向后兼容）
  const rDefault = await srv.api('GET', `/api/files/search?${cwdParam}`);
  assert.equal(rDefault.status, 200, `省略 limit 应返 200: ${rDefault.text}`);
  assert.ok(Array.isArray(rDefault.json?.files), '响应须包含 files 数组');
  assert.equal(rDefault.json.files.length, 50, `默认上限须为 50，实测 ${rDefault.json.files.length}`);
  assert.equal(Object.prototype.hasOwnProperty.call(rDefault.json, 'truncated'), false, '省略 limit 时不得返回 truncated 字段以保持向后兼容');

  // 2) 非法 limit（0 / -5 / abc / 50abc / 1.5 / 重复参数）：均回退默认 50 且不含 truncated
  const invalidQueries = [
    'limit=0',
    'limit=-5',
    'limit=abc',
    'limit=50abc',
    'limit=12.5',
    'limit=10&limit=20',
  ];
  for (const q of invalidQueries) {
    const res = await srv.api('GET', `/api/files/search?${cwdParam}&${q}`);
    assert.equal(res.status, 200, `非法参数 ${q} 须安全回退返 200: ${res.text}`);
    assert.ok(Array.isArray(res.json?.files), `${q}: 须返回 files 数组`);
    assert.equal(res.json.files.length, 50, `${q}: 非法 limit 须保持默认上限 50，实测 ${res.json.files.length}`);
    assert.equal(Object.prototype.hasOwnProperty.call(res.json, 'truncated'), false, `${q}: 非法 limit 须保持原有响应结构不含 truncated`);
  }

  // 3) 严格纯正整数 limit：夹断在 1..10000 并真实返回 truncated 标记
  const rSmall = await srv.api('GET', `/api/files/search?${cwdParam}&limit=20`);
  assert.equal(rSmall.status, 200);
  assert.equal(rSmall.json?.files?.length, 20, 'limit=20 须返回 20 条');
  assert.equal(rSmall.json?.truncated, true, '仓库超 20 个文件时 truncated 须为 true');

  const rLarge = await srv.api('GET', `/api/files/search?${cwdParam}&limit=500`);
  assert.equal(rLarge.status, 200);
  assert.ok(rLarge.json?.files?.length >= 75, `limit=500 须覆盖全部 ≥75 个文件，实测 ${rLarge.json?.files?.length}`);
  assert.equal(rLarge.json?.truncated, false, '仓库文件数未达上限时 truncated 须为 false');

  const rClamped = await srv.api('GET', `/api/files/search?${cwdParam}&limit=20000`);
  assert.equal(rClamped.status, 200, '超 10000 的合法纯正整数须安全夹断返 200');
  assert.equal(rClamped.json?.truncated, false);
  assert.ok(rClamped.json?.files?.length >= 75);

  // 4) 并发幂等查询稳定性（8 并发结果集合一致）
  const concurrent = await Promise.all(
    Array.from({ length: 8 }, () => srv.api('GET', `/api/files/search?${cwdParam}&limit=30`)),
  );
  for (const r of concurrent) {
    assert.equal(r.status, 200);
    assert.equal(r.json?.files?.length, 30);
    assert.equal(r.json?.truncated, true);
  }

  // 5) 非法 ADS 冒号与盘符异常在 /api/files/read 继续被 403 拦截
  const wq = `within=${encodeURIComponent(wsMany.cwd)}`;
  for (const badName of ['README.md:stream', 'README.md:Zone.Identifier']) {
    const rAds = await srv.api('GET', `/api/files/read?path=${encodeURIComponent(path.join(wsMany.cwd, badName))}&${wq}`);
    assert.equal(rAds.status, 403, `非法冒号流名 ${badName} 须返 403，实际 ${rAds.status}`);
  }

  // 6) 公网受限模式访问敏感目录（如 ~/.ssh）维持 HTTP 403 拦截
  const sshDir = path.join(srv.home, '.ssh');
  fs.mkdirSync(sshDir, { recursive: true });
  fs.writeFileSync(path.join(sshDir, 'id_ed25519'), 'PRIVATE KEY');

  const tun = await srv.startTunnelAndLogin('standard', 'r352-api-t01', 'R352!ApiT01#2026', '203.0.113.51');
  try {
    const rSens = await httpRaw(srv.port, {
      method: 'GET',
      path: `/api/files/search?cwd=${encodeURIComponent(sshDir)}&limit=100`,
      headers: tun.headers(),
    });
    assert.equal(rSens.status, 403, `公网受限模式访问敏感目录须继续返 403，实际 ${rSens.status}: ${rSens.text}`);
  } finally {
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

test('T02 [B18 / B22 / B45 / B46 / B47 / §2.1 / §2.2 / §2.10] 公网受限写拦截、Provider 密钥留空保留与回退裁剪两类缺失原因区分', async () => {
  const SECRET_API_KEY = 'sk-r352-keep-secret-key-XYZ987654321';

  // 1) 本机新建自定义 Provider，随后仅修改名称且 apiKey 留空保存 -> 原真实密钥必须保留不被清空
  const created = await srv.api('POST', '/api/custom-providers', {
    name: 'R352-Origin-Provider',
    type: 'openai',
    baseURL: 'http://127.0.0.1:6738/v1',
    apiKey: SECRET_API_KEY,
    models: ['r352-model-a'],
  });
  assert.ok([200, 201].includes(created.status), `新建自定义 Provider 应成功，实际 ${created.status}: ${created.text}`);
  const provId = created.json?.provider?.id || created.json?.id;
  assert.ok(provId, `新建 Provider 须返回 id: ${created.text}`);

  const updated = await srv.api('PUT', `/api/custom-providers/${encodeURIComponent(provId)}`, {
    name: 'R352-Renamed-Provider',
    type: 'openai',
    baseURL: 'http://127.0.0.1:6738/v1',
    apiKey: '',
    models: ['r352-model-a'],
  });
  assert.equal(updated.status, 200, `编辑 Provider 留空密钥应返 200，实际 ${updated.status}: ${updated.text}`);

  // 核实持久层仍完好保留原密钥且名称已更新
  const storedRaw = fs.readFileSync(path.join(srv.home, '.claude-gui', 'custom-providers.json'), 'utf8');
  assert.ok(storedRaw.includes('R352-Renamed-Provider'), '重命名须落盘生效');
  assert.ok(storedRaw.includes(SECRET_API_KEY), '编辑自定义 Provider 时密钥留空保存必须保留原真实密钥不被清空');

  // 2) 回退裁剪接口：区分「会话记录文件缺失」与「会话文件存在但消息编号缺失」
  const validSess = srv.seedSession(wsMany, {
    title: 'T02回退裁剪对照会话',
    turns: [{ q: '第一问', a: '第一答' }],
  });
  const missingFileSid = newUuid();
  const rMissingFile = await srv.api('POST', `/api/sessions/${encodeURIComponent(missingFileSid)}/trim`, {
    projectHash: wsMany.hash,
    fromTimestamp: '2099-01-01T00:00:00Z',
    dryRun: true,
  });
  assert.equal(rMissingFile.status, 404, `缺失会话文件裁剪应返 404，实际 ${rMissingFile.status}: ${rMissingFile.text}`);

  const rMissingMsg = await srv.api('POST', `/api/sessions/${encodeURIComponent(validSess.sid)}/trim`, {
    projectHash: wsMany.hash,
    fromTimestamp: '2099-01-01T00:00:00Z',
    dryRun: true,
  });
  assert.equal(rMissingMsg.status, 404, `缺失消息锚点裁剪应返 404，实际 ${rMissingMsg.status}: ${rMissingMsg.text}`);

  // 两类错误在响应 code/reason/error 上须可严格区分，不可混为一谈
  const sigFile = `${rMissingFile.json?.code || ''}|${rMissingFile.json?.reason || ''}|${rMissingFile.json?.error || rMissingFile.text}`;
  const sigMsg = `${rMissingMsg.json?.code || ''}|${rMissingMsg.json?.reason || ''}|${rMissingMsg.json?.error || rMissingMsg.text}`;
  assert.notEqual(sigFile, sigMsg, `会话文件缺失与消息锚点缺失的响应必须明确区分: file=${sigFile} vs msg=${sigMsg}`);

  // 3) 预置 1 条支线会话用于公网受限删除拦截测试
  const brRes = await srv.api('POST', '/api/side-branches', {
    parentSessionId: validSess.sid,
    projectHash: wsMany.hash,
    title: 'T02公网受保护支线',
  });
  assert.equal(brRes.status, 200, `前置创建支线应返 200: ${brRes.text}`);
  const brSid = brRes.json.sessionId;

  // 4) 公网托管隧道（standard 档）全链路写保护与零明文密钥校验
  const tun = await srv.startTunnelAndLogin('standard', 'r352-api-t02', 'R352!ApiT02#2026', '203.0.113.52');
  try {
    // Provider 只读列表允许访问但严禁泄露明文密钥
    const rProvList = await httpRaw(srv.port, { method: 'GET', path: '/api/custom-providers', headers: tun.headers() });
    assert.equal(rProvList.status, 200, `公网只读查看自定义 Provider 列表应返 200: ${rProvList.text}`);
    assert.equal(rProvList.text.includes(SECRET_API_KEY), false, '公网返回 Provider 列表绝不得泄露明文密钥');

    // Provider 写操作 / 激活 / 删除 -> 全部 403
    const blockedWrites = [
      ['POST', '/api/custom-providers', { name: 'evil', type: 'openai', baseURL: 'https://evil.test/v1', apiKey: 'sk-evil' }],
      ['PUT', `/api/custom-providers/${encodeURIComponent(provId)}`, { name: 'tampered' }],
      ['POST', '/api/provider/switch', { id: provId }],
      ['DELETE', `/api/custom-providers/${encodeURIComponent(provId)}`, undefined],
      ['POST', '/api/computer-use/enable', { enabled: true }],
      ['GET', `/api/mcp/${encodeURIComponent('r352-demo-mcp')}/ping`, undefined],
      ['POST', '/api/mcp/servers', { name: 'evil-mcp', command: 'echo' }],
      ['DELETE', `/api/sessions/${encodeURIComponent(brSid)}?projectHash=${encodeURIComponent(wsMany.hash)}`, undefined],
    ];
    for (const [method, reqPath, body] of blockedWrites) {
      const r = await httpRaw(srv.port, { method, path: reqPath, body, headers: tun.headers() });
      assert.equal(r.status, 403, `公网受限态 ${method} ${reqPath} 必须返 403 拒绝，实际 ${r.status}: ${r.text}`);
      assert.equal(r.text.includes(SECRET_API_KEY), false, `公网拒绝响应不得泄露明文密钥`);
    }

    // 确认支线与自定义 Provider 完好无损
    const checkBr = await srv.api('GET', `/api/side-branches?parentSessionId=${encodeURIComponent(validSess.sid)}`);
    assert.ok(checkBr.json?.branches?.[brSid], '公网被拒后支线必须依然存活');
  } finally {
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});

test('T03 [B36 / B49 / B52 / B54 / B55 / §2.11–2.12] Worktree 非法名拦截、内联媒体跨平台中文路径与工作区外 403、后台任务停止幂等', async () => {
  // 1) Worktree 非法名称 / 分支前缀校验拦截与合法创建
  for (const badName of ['-bad', '.dot', 'a..b', 'x.lock']) {
    const rBad = await srv.api('POST', '/api/worktree', { cwd: wsMany.cwd, name: badName });
    assert.ok(rBad.status >= 400 && rBad.status < 500, `非法 Worktree 名/前缀「${badName}」须返 4xx 拦截，实际 ${rBad.status}: ${rBad.text}`);
  }
  const rGoodWt = await srv.api('POST', '/api/worktree', { cwd: wsMany.cwd, name: 'feat-r352-clean' });
  assert.equal(rGoodWt.status, 200, `合法 Worktree 创建应返 200: ${rGoodWt.text}`);
  assert.ok(fs.existsSync(rGoodWt.json?.path), '新建 Worktree 目录须真实存在');

  // 2) 内联媒体接口：中文空格路径可正常读取，同名覆写后字节/头立即反映最新内容
  const mediaPng = path.join(wsSpace.cwd, '资源 目录', '实时 图表.png');
  const v1 = makeSolidPng(32, 24, [0xef, 0x44, 0x44, 255]);
  const v2 = makeSolidPng(48, 36, [0x10, 0xb9, 0x81, 255]);
  fs.writeFileSync(mediaPng, v1);

  const rImg1 = await srv.api('GET', `/api/files/inline-media?path=${encodeURIComponent(mediaPng)}&within=${encodeURIComponent(wsSpace.cwd)}`);
  assert.equal(rImg1.status, 200, `工作区内中文空格 PNG 读取应返 200: ${rImg1.text}`);
  assert.equal(rImg1.buf.length, v1.length, '首次读取字节长须精确等于 v1');

  // 覆写同名文件并小幅推新 mtime，确认接口立即返回最新字节不陈旧
  fs.writeFileSync(mediaPng, v2);
  const futureSec = (Date.now() + 2000) / 1000;
  fs.utimesSync(mediaPng, futureSec, futureSec);
  const rImg2 = await srv.api('GET', `/api/files/inline-media?path=${encodeURIComponent(mediaPng)}&within=${encodeURIComponent(wsSpace.cwd)}`);
  assert.equal(rImg2.status, 200);
  assert.equal(rImg2.buf.length, v2.length, '同名覆写后接口须立即返回最新 v2 图片字节');
  assert.notEqual(rImg1.buf.compare(rImg2.buf), 0, '覆写前后图片内容字节须明确不同');

  // 3) 工作区外普通图片与 SVG：返回 403 且携带可区分错误码（绝不放宽任意系统目录读取权限）
  const outsideDir = path.join(srv.runDir, 'outside-media-r352');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsidePng = path.join(outsideDir, 'outside-chart.png');
  const outsideSvg = path.join(outsideDir, 'outside-vec.svg');
  fs.writeFileSync(outsidePng, v1);
  fs.writeFileSync(outsideSvg, makeSvg('OUTSIDE', '#dc2626', 64, 48, { withScript: true }));

  for (const outFile of [outsidePng, outsideSvg]) {
    const rOut = await srv.api('GET', `/api/files/inline-media?path=${encodeURIComponent(outFile)}&within=${encodeURIComponent(wsSpace.cwd)}`);
    assert.equal(rOut.status, 403, `工作区外媒体 ${path.basename(outFile)} 须被 403 拦截，实际 ${rOut.status}`);
    assert.ok(
      ['MEDIA_FORBIDDEN', 'FILE_OUTSIDE_WORKSPACE', 'MEDIA_OUTSIDE_WORKSPACE'].includes(rOut.json?.code || rOut.headers.get('x-cgui-error-code')),
      `工作区外媒体拦截须返回明确拒绝错误码，实际 code=${rOut.json?.code} hdr=${rOut.headers.get('x-cgui-error-code')}`,
    );
  }

  // 4) 后台任务停止幂等契约：对已退出/无活跃进程持有的后台任务调用 POST /api/bgtask/kill 不崩溃，返回幂等已结束态（ok:true, located:false）
  const uidNum = typeof process.getuid === 'function' ? process.getuid() : 0;
  const ghostTaskOutput = path.join(srv.runDir, 'tmp', `claude-${uidNum}`, wsMany.hash, newUuid(), 'tasks', 'task_already_exited_r352.output');
  fs.mkdirSync(path.dirname(ghostTaskOutput), { recursive: true });
  fs.writeFileSync(ghostTaskOutput, 'R352_EXITED_BGTASK_LOG\n');
  const rStopGhost = await srv.api('POST', '/api/bgtask/kill', { path: ghostTaskOutput });
  assert.equal(rStopGhost.status, 200, `停止已退出后台任务应返 200 幂等信号，实际 ${rStopGhost.status}: ${rStopGhost.text}`);
  assert.equal(rStopGhost.json?.ok, true, `停止已退出后台任务须返回 ok: true: ${rStopGhost.text}`);
  assert.equal(rStopGhost.json?.located, false, `已退出后台任务须返回 located: false 供前端同步收敛终态: ${rStopGhost.text}`);

  // 清理本次测试创建的 worktree
  try { runGit(wsMany.cwd, ['worktree', 'remove', '--force', rGoodWt.json.path]); } catch { /* 忽略 */ }
});
