// r361b-inline-media-overhaul 后端 HTTP 与分层授权安全契约黑盒测试（T01–T05，精确覆盖 B06–B10）
// 依据：.devflow/r361b-inline-media-overhaul-接口.md（§1.2, §2, B06–B10）
// 纯黑盒原则：仅经公开 HTTP API 与隔离临时环境交互，零内部源码导入、零内部层 Mock。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertMediaError,
  assertMediaOkHeaders,
  httpRaw,
  makeHtmlPayload,
  makeMp4,
  makeOversizedSvg,
  makeSizedPng,
  makeXxeSvg,
  mediaUrl,
  newUuid,
  rmDirSafe,
  safeSymlink,
  startIsolatedServer,
  uniq,
  waitFor,
  WIN_SDK_FAKE_CLI_SKIP,
  writeFileEnsure,
} from './helpers/harness.mjs';

// ===========================================================================
// T01 [B06] 纯本机模式放行系统临时目录媒体（含 macOS /tmp↔/private/tmp 别名与深层独立 TMPDIR）
// ===========================================================================
test('T01 [B06] 纯本机模式放行系统临时目录 PNG/MP4、macOS /tmp 别名与 $HOME 内深层独立 TMPDIR', async () => {
  const srv = await startIsolatedServer({ tag: 'b06-base' });
  const macTmpRun = process.platform === 'darwin'
    ? fs.mkdtempSync(path.join('/tmp', 'cgui-r361b-b06-alias-'))
    : null;
  let srvDeep = null;
  let deepRoot = null;

  try {
    // 1) 系统默认临时目录（本隔离后端 TMPDIR）内合法 PNG & MP4 -> 200 + 完整安全头 + 字节精确一致
    const tmpPngBytes = makeSizedPng(64, 48, [0x25, 0x63, 0xeb]);
    const tmpMp4Bytes = makeMp4();
    const tmpPng = writeFileEnsure(path.join(srv.tmpDir, 'b06-chart.png'), tmpPngBytes);
    const tmpMp4 = writeFileEnsure(path.join(srv.tmpDir, 'b06-clip.mp4'), tmpMp4Bytes);

    for (const method of ['GET', 'HEAD']) {
      const rPng = await httpRaw(srv.port, { method, path: mediaUrl(tmpPng) });
      assert.equal(rPng.status, 200, `T01 TMPDIR PNG (${method}) 应返 200，实际 ${rPng.status}: ${rPng.text}`);
      assertMediaOkHeaders(rPng, {
        expectedMimes: ['image/png'],
        expectedKind: 'image',
        expectedSize: tmpPngBytes.length,
        isHead: method === 'HEAD',
        label: `T01 TMPDIR PNG (${method})`,
      });
      if (method === 'GET') assert.ok(rPng.body.equals(tmpPngBytes), 'TMPDIR PNG 字节须与原文件完全一致');

      const rMp4 = await httpRaw(srv.port, { method, path: mediaUrl(tmpMp4) });
      assert.equal(rMp4.status, 200, `T01 TMPDIR MP4 (${method}) 应返 200，实际 ${rMp4.status}: ${rMp4.text}`);
      assertMediaOkHeaders(rMp4, {
        expectedMimes: ['video/mp4'],
        expectedKind: 'video',
        expectedSize: tmpMp4Bytes.length,
        isHead: method === 'HEAD',
        label: `T01 TMPDIR MP4 (${method})`,
      });
      if (method === 'GET') assert.ok(rMp4.body.equals(tmpMp4Bytes), 'TMPDIR MP4 字节须与原文件完全一致');
    }

    // 2) macOS /tmp ↔ /private/tmp 双向别名放行
    if (process.platform === 'darwin' && macTmpRun) {
      const aliasName = 'mac-alias.png';
      const viaTmp = path.join(macTmpRun, aliasName);
      const viaPrivateTmp = path.join(fs.realpathSync(macTmpRun), aliasName);
      writeFileEnsure(viaTmp, tmpPngBytes);

      for (const [desc, p] of [['/tmp 路径', viaTmp], ['/private/tmp 路径', viaPrivateTmp]]) {
        const r = await httpRaw(srv.port, { path: mediaUrl(p) });
        assert.equal(r.status, 200, `T01 macOS ${desc} 须放行 200，实际 ${r.status}: ${r.text}`);
        assert.ok(r.body.equals(tmpPngBytes), `T01 macOS ${desc} 字节须精确一致`);
      }
    }

    // 3) 隔离环境 HOME 位于 /tmp 下且显式设置深层独立 TMPDIR=$HOME/deep-tmp：
    //    放行深层独立 TMPDIR 媒体，同时仍拒绝 $HOME 内非工作区私有文件
    const sharedTmpBase = process.platform === 'darwin' ? '/tmp' : os.tmpdir();
    deepRoot = fs.realpathSync(fs.mkdtempSync(path.join(sharedTmpBase, 'cgui-r361b-b06-deep-')));
    const deepHome = path.join(deepRoot, 'home');
    const deepTmp = path.join(deepHome, 'deep-tmp');
    fs.mkdirSync(deepTmp, { recursive: true });
    srvDeep = await startIsolatedServer({
      tag: 'b06-deep',
      customHome: deepHome,
      customTmpDir: deepTmp,
    });

    const deepOkPng = writeFileEnsure(path.join(deepTmp, 'nested', 'deep-ok.png'), tmpPngBytes);
    const homePrivPng = writeFileEnsure(path.join(deepHome, 'private', 'secret.png'), tmpPngBytes);

    const rDeepOk = await httpRaw(srvDeep.port, { path: mediaUrl(deepOkPng) });
    assert.equal(rDeepOk.status, 200, `深层独立 TMPDIR 媒体须放行 200，实际 ${rDeepOk.status}: ${rDeepOk.text}`);
    assert.ok(rDeepOk.body.equals(tmpPngBytes), '深层独立 TMPDIR 媒体字节须精确一致');

    const rHomePriv = await httpRaw(srvDeep.port, { path: mediaUrl(homePrivPng) });
    assertMediaError(rHomePriv, 403, 'MEDIA_FORBIDDEN', {
      label: 'T01 共享上层 /tmp 不得放行 $HOME 内非工作区私有文件',
      forbidPaths: [deepHome],
    });
  } finally {
    if (srvDeep) await srvDeep.stop();
    await srv.stop();
    rmDirSafe(macTmpRun);
    rmDirSafe(deepRoot);
  }
});

// ===========================================================================
// T02 [B07] 工作区祖先/自建软链逃逸不可复活、共享临时目录 $HOME 软链隔离与异常 TMPDIR 边界
// ===========================================================================
test('T02 [B07] 工作区多级软链逃逸不可复活、共享临时目录 $HOME 软链隔离、异常 TMPDIR 与缺失 404 对照', async () => {
  const sharedTmpBase = process.platform === 'darwin' ? '/tmp' : os.tmpdir();
  const sharedRoot = fs.mkdtempSync(path.join(sharedTmpBase, 'cgui-r361b-b07-shared-'));
  const sharedHome = path.join(sharedRoot, 'home');
  const sharedWsParent = path.join(sharedRoot, 'ws-wrap');
  const srv = await startIsolatedServer({
    tag: 'b07-main',
    customHome: sharedHome,
  });
  let srvHomeTmp = null;
  let srvRootTmp = null;

  try {
    const pngBytes = makeSizedPng(40, 32, [0xef, 0x44, 0x44]);
    const ws = srv.createWorkspace('ws', { parentDir: sharedWsParent, exactName: true });
    const tmpSecretDir = path.join(sharedRoot, 'tmp-secret-dir');
    const tmpSecretPng = writeFileEnsure(path.join(tmpSecretDir, 'secret-in-tmp.png'), pngBytes);
    const outsidePng = writeFileEnsure(path.join(srv.outsideDir, 'out-priv.png'), pngBytes);
    const outsideEnv = writeFileEnsure(path.join(srv.outsideDir, 'out-priv.env'), 'SECRET=1\n');
    const homePrivPng = writeFileEnsure(path.join(sharedHome, 'private', 'home-secret.png'), pngBytes);
    const homePrivEnv = writeFileEnsure(path.join(sharedHome, 'private', 'home-secret.env'), 'HOME_SECRET=1\n');
    const sshPng = writeFileEnsure(path.join(sharedHome, '.ssh', 'id.png'), pngBytes);

    // 1) 工作区内文件级软链指向临时目录中真实图片
    const wsEscapeFile = safeSymlink(tmpSecretPng, path.join(ws.cwd, 'escape.png'), 'file');
    // 2) 工作区外自建目录软链指向工作区，再经工作区内软链逃逸
    const aliasWs = safeSymlink(ws.cwd, path.join(sharedRoot, 'alias-ws'), 'dir');
    // 3) 工作区内嵌套目录级软链指向临时目录中另一目录
    const wsNestedLinkDir = safeSymlink(tmpSecretDir, path.join(ws.cwd, 'sub', 'link-dir'), 'dir');
    // 4) 临时目录内软链指向受保护目录 / 外部媒体 / 外部非媒体 / 内部非媒体
    const tmpLinkSsh = safeSymlink(sshPng, path.join(srv.tmpDir, 'link-ssh.png'), 'file');
    const tmpLinkOutPng = safeSymlink(outsidePng, path.join(srv.tmpDir, 'link-out.png'), 'file');
    const tmpLinkOutEnv = safeSymlink(outsideEnv, path.join(srv.tmpDir, 'link-out-env.png'), 'file');
    const tmpInnerEnv = writeFileEnsure(path.join(srv.tmpDir, 'inner.env'), 'INNER=1\n');
    const tmpInnerLinkEnv = safeSymlink(tmpInnerEnv, path.join(srv.tmpDir, 'inner-link.png'), 'file');
    // 5) 起点位于 $HOME 外的共享 /tmp 软链指向 $HOME 内非工作区私有文件（媒体与非媒体）
    const sharedLeakMedia = safeSymlink(homePrivPng, path.join(sharedRoot, 'leak-media.png'), 'file');
    const sharedLeakEnv = safeSymlink(homePrivEnv, path.join(sharedRoot, 'leak-env.png'), 'file');

    const forbiddenCases = [
      ['工作区内文件软链逃逸至临时目录（不可复活）', wsEscapeFile, ws.cwd],
      ['工作区外自建目录软链+工作区内逃逸软链', path.join(aliasWs, 'escape.png'), ws.cwd],
      ['工作区内嵌套目录级软链逃逸至临时目录', path.join(wsNestedLinkDir, 'secret-in-tmp.png'), ws.cwd],
      ['含 .. 从工作区穿越至临时目录', `${ws.cwd}/../tmp-secret-dir/secret-in-tmp.png`, ws.cwd],
      ['含 .. 从临时目录折回外部目录', `${srv.tmpDir}/../outside/out-priv.png`, undefined],
      ['临时目录内软链指向受保护 .ssh', tmpLinkSsh, undefined],
      ['临时目录内软链指向临时目录外媒体', tmpLinkOutPng, undefined],
      ['临时目录内软链指向临时目录外非媒体', tmpLinkOutEnv, undefined],
      ['共享 /tmp 下的 $HOME 非工作区私有图', homePrivPng, undefined],
      ['共享 /tmp 软链指向 $HOME 非工作区私有媒体', sharedLeakMedia, undefined],
      ['共享 /tmp 软链指向 $HOME 非工作区私有非媒体', sharedLeakEnv, undefined],
    ];

    if (process.platform === 'darwin') {
      // macOS 显式测试 within=/tmp/... 而 path=/private/tmp/... 别名组合
      const withinTmpAlias = ws.cwd.replace(/^\/private\/tmp\b/, '/tmp');
      const pathPrivateAlias = wsEscapeFile.startsWith('/private/') ? wsEscapeFile : `/private${wsEscapeFile}`;
      forbiddenCases.unshift(['macOS within=/tmp 别名 + path=/private/tmp 逃逸软链', pathPrivateAlias, withinTmpAlias]);
    }

    for (const [desc, p, w] of forbiddenCases) {
      for (const method of ['GET', 'HEAD']) {
        const r = await httpRaw(srv.port, { method, path: mediaUrl(p, { within: w }) });
        assertMediaError(r, 403, 'MEDIA_FORBIDDEN', {
          isHead: method === 'HEAD',
          label: `T02 ${desc} (${method})`,
        });
      }
    }

    // 合法临时目录内部软链指向同临时目录非媒体后缀 -> 403 MEDIA_UNSUPPORTED_TYPE
    const rInnerNonMedia = await httpRaw(srv.port, { path: mediaUrl(tmpInnerLinkEnv) });
    assertMediaError(rInnerNonMedia, 403, 'MEDIA_UNSUPPORTED_TYPE', {
      label: 'T02 合法临时目录内软链指向非媒体后缀',
    });

    // 对照 ⑥：系统临时目录内不存在子目录中的合法 .png -> 404 MEDIA_NOT_FOUND
    const rTmpMissing = await httpRaw(srv.port, {
      path: mediaUrl(path.join(srv.tmpDir, 'nonexistent-sub', 'absent.png')),
    });
    assertMediaError(rTmpMissing, 404, 'MEDIA_NOT_FOUND', {
      label: 'T02 临时目录内不存在子目录的合法 .png 须返 404',
    });

    // 异常配置 ①：TMPDIR 恰好等于 $HOME 时，访问 $HOME 内非工作区私有图一律 403 MEDIA_FORBIDDEN
    const eqHome = path.join(srv.runDir, 'eq-home');
    fs.mkdirSync(eqHome, { recursive: true });
    srvHomeTmp = await startIsolatedServer({ tag: 'b07-home-tmp', customHome: eqHome, customTmpDir: eqHome });
    const eqPrivPng = writeFileEnsure(path.join(eqHome, 'private', 'eq-secret.png'), pngBytes);
    const rEqHome = await httpRaw(srvHomeTmp.port, { path: mediaUrl(eqPrivPng) });
    assertMediaError(rEqHome, 403, 'MEDIA_FORBIDDEN', { label: 'T02 TMPDIR===$HOME 须拒私有文件' });

    // 异常配置 ②：TMPDIR 指向磁盘根 '/' 时自动忽略异常根，访问非白名单文件仍 403 MEDIA_FORBIDDEN
    if (process.platform !== 'win32') {
      srvRootTmp = await startIsolatedServer({ tag: 'b07-root-tmp', customTmpDir: '/' });
      const rootOutPng = writeFileEnsure(path.join(srvRootTmp.outsideDir, 'root-blocked.png'), pngBytes);
      const rRootTmp = await httpRaw(srvRootTmp.port, { path: mediaUrl(rootOutPng) });
      assertMediaError(rRootTmp, 403, 'MEDIA_FORBIDDEN', { label: 'T02 TMPDIR=/ 异常根须忽略并拒绝非白名单媒体' });
    }
  } finally {
    if (srvRootTmp) await srvRootTmp.stop();
    if (srvHomeTmp) await srvHomeTmp.stop();
    await srv.stop();
    rmDirSafe(sharedRoot);
  }
});

// ===========================================================================
// T03 [B08] 本机本会话白名单单文件授权（主会话/支线/子代理、实时+历史、隔离、已删 404、父目录换链 403）
// ===========================================================================
test('T03 [B08] 本机本会话白名单单文件授权（主/支线/子代理、实时与历史、隔离、删后 404 与父目录换链 403）', async () => {
  const srv = await startIsolatedServer({ tag: 'b08-session' });

  try {
    const ws = srv.createWorkspace('b08-ws');
    const pngBytes = makeSizedPng(56, 40, [0x0f, 0x76, 0x6e]);
    const wsOkPng = writeFileEnsure(path.join(ws.cwd, 'out', 'ws-ok.png'), pngBytes);

    // 工作区外、非临时目录、非敏感目录的外部交付目录
    const dirA = path.join(srv.outsideDir, 'deliver-a');
    const dirSwap = path.join(srv.outsideDir, 'deliver-swap');
    const dirSwapBackup = path.join(srv.outsideDir, 'deliver-swap-orig');
    const dirSwapEvil = path.join(srv.outsideDir, 'deliver-swap-evil');
    fs.mkdirSync(path.join(dirA, 'sub'), { recursive: true });
    fs.mkdirSync(dirSwap, { recursive: true });
    fs.mkdirSync(dirSwapEvil, { recursive: true });

    const deliveredWrite = writeFileEnsure(path.join(dirA, 'delivered-write.png'), pngBytes);
    const deliveredSend = writeFileEnsure(path.join(dirA, 'delivered-send.png'), pngBytes);
    const siblingPng = writeFileEnsure(path.join(dirA, 'sibling.png'), pngBytes);
    const dotDotTarget = writeFileEnsure(path.join(dirA, 'dotdot.png'), pngBytes);
    const dotDotInput = `${dirA}${path.sep}sub${path.sep}..${path.sep}dotdot.png`;
    const subagentOut = writeFileEnsure(path.join(dirA, 'subagent-out.png'), pngBytes);
    const swapTarget = writeFileEnsure(path.join(dirSwap, 'target.png'), pngBytes);
    writeFileEnsure(path.join(dirSwapEvil, 'target.png'), makeSizedPng(32, 32, [0xdc, 0x26, 0x26]));

    // 主会话 A：包含 Write / SendUserFile / 含 .. 的 Write / Bash 打印 sibling / 未知扩展工具返回 sibling
    const sessA = srv.seedSession(ws, {
      title: 'B08主会话A',
      turns: [
        {
          q: '产出工作区外交付图',
          tools: [
            { id: 'toolu_b08_write', name: 'Write', input: { file_path: deliveredWrite, content: '(png)' }, result: `Wrote ${deliveredWrite}` },
            { id: 'toolu_b08_send', name: 'SendUserFile', input: { file_path: deliveredSend }, result: `Sent ${deliveredSend}` },
            { id: 'toolu_b08_swap', name: 'Write', input: { file_path: swapTarget, content: '(png)' }, result: `Wrote ${swapTarget}` },
            { id: 'toolu_b08_dotdot', name: 'Write', input: { file_path: dotDotInput, content: '(png)' }, result: `Wrote ${dotDotInput}` },
            { id: 'toolu_b08_bash', name: 'Bash', input: { command: `echo "Saved ${siblingPng}"` }, result: `Saved ${siblingPng}` },
            { id: 'toolu_b08_unknown', name: 'mcp__unknown_ext__dump', input: { out: siblingPng }, result: JSON.stringify({ path: siblingPng }) },
          ],
          a: 'B08_MAIN_A_DONE',
        },
      ],
    });

    // 主会话 A 所属子智能体成功写入 subagent-out.png
    srv.writeSubagent(ws, sessA.sid, 'agent-b08sub1', {
      tools: [
        { id: 'toolu_b08_sub_w', name: 'Write', input: { file_path: subagentOut, content: '(png)' }, result: `Wrote ${subagentOut}` },
      ],
      finalText: 'B08_SUBAGENT_DONE',
    });

    // 另一独立会话 B（未产出上述任何文件）
    const sessB = srv.seedSession(ws, {
      title: 'B08独立会话B',
      turns: [{ q: '普通提问', a: 'B08_SESS_B_DONE' }],
    });

    // 1) 主会话 A 合法 sessionId -> deliveredWrite / deliveredSend / subagentOut / swapTarget 均 200
    for (const [desc, p] of [
      ['Write 产出单文件', deliveredWrite],
      ['SendUserFile 产出单文件', deliveredSend],
      ['所属子智能体 Write 产出单文件', subagentOut],
      ['换链前合法产出文件', swapTarget],
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const r = await httpRaw(srv.port, { method, path: mediaUrl(p, { sessionId: sessA.sid }) });
        assert.equal(r.status, 200, `T03 ${desc} (${method}) 应返 200，实际 ${r.status}: ${r.text}`);
        assertMediaOkHeaders(r, {
          expectedMimes: ['image/png'],
          expectedKind: 'image',
          expectedSize: pngBytes.length,
          isHead: method === 'HEAD',
          label: `T03 ${desc} (${method})`,
        });
      }
    }

    // 2) 同目录隔离、Bash/未知扩展不解锁、含 .. 入参、跨会话 B、非 UUID sessionId -> 一律 403 MEDIA_FORBIDDEN
    const denyCases = [
      ['同目录 sibling.png（Bash+未知工具提及）', siblingPng, sessA.sid],
      ['含 .. 入参 Write 产物 dotdot.png', dotDotTarget, sessA.sid],
      ['跨会话 B 请求主会话 A 产物', deliveredWrite, sessB.sid],
      ['非 UUID sessionId 请求工作区外产物', deliveredWrite, 'not-a-valid-uuid'],
      ['无 sessionId 请求工作区外产物', deliveredWrite, undefined],
    ];
    for (const [desc, p, sid] of denyCases) {
      const r = await httpRaw(srv.port, { path: mediaUrl(p, { sessionId: sid }) });
      assertMediaError(r, 403, 'MEDIA_FORBIDDEN', { label: `T03 ${desc}` });
    }

    // 非 UUID sessionId 访问合法工作区文件时静默忽略，不影响 200
    const rIgnoreBadSid = await httpRaw(srv.port, {
      path: mediaUrl(wsOkPng, { within: ws.cwd, sessionId: 'invalid-sid-fmt' }),
    });
    assert.equal(rIgnoreBadSid.status, 200, `非 UUID sessionId 不得影响合法工作区文件 200，实际 ${rIgnoreBadSid.status}`);

    // 3) 支线会话：经公开 POST /api/side-branches 派生支线，并在支线中实时或历史写入 branch-out.png
    const branchRes = await srv.api('POST', '/api/side-branches', {
      parentSessionId: sessA.sid,
      projectHash: ws.hash,
      title: 'B08支线会话',
    });
    assert.equal(branchRes.status, 200, `创建支线会话失败: ${branchRes.text}`);
    const branchSid = branchRes.json.sessionId;
    const branchOut = writeFileEnsure(path.join(dirA, 'branch-out.png'), pngBytes);

    if (!WIN_SDK_FAKE_CLI_SKIP) {
      // 实时流验证：在支线会话用假 CLI 实时执行 Write 产出 branchOut，在主会话 A 用假 CLI 实时执行 Write 产出 liveOut
      const liveOut = path.join(dirA, 'live-delivered.png');
      srv.writeScript('b08-branch-write', [
        {
          toolCall: {
            id: 'toolu_b08_branch_live',
            name: 'Write',
            input: { file_path: branchOut, content: '(png)' },
            writePng: { path: branchOut, width: 56, height: 40, rgb: [0x93, 0x33, 0xea] },
            result: `Wrote ${branchOut}`,
          },
        },
        { say: 'B08_BRANCH_LIVE_OK' },
      ]);
      const bChat = await srv.api('POST', '/api/chat', {
        sessionId: branchSid,
        cwd: ws.cwd,
        prompt: '支线写入外部图 R361B_SCRIPT:b08-branch-write',
        permissionMode: 'default',
      });
      assert.equal(bChat.status, 200, `支线实时对话启动失败: ${bChat.text}`);
      const bSse = srv.openSse(bChat.json.pid);
      try {
        assert.ok(await bSse.waitEvent((e) => e && (e.type === 'done' || e.type === 'result'), 20_000), '支线实时对话须正常完成');
      } finally {
        bSse.close();
      }
      const rBranchOk = await httpRaw(srv.port, { path: mediaUrl(branchOut, { sessionId: branchSid }) });
      assert.equal(rBranchOk.status, 200, `支线自身 Write 产物带支线 sessionId 应返 200，实际 ${rBranchOk.status}: ${rBranchOk.text}`);
      const rBranchSibling = await httpRaw(srv.port, { path: mediaUrl(siblingPng, { sessionId: branchSid }) });
      assertMediaError(rBranchSibling, 403, 'MEDIA_FORBIDDEN', { label: 'T03 支线不得访问同目录未产出 sibling.png' });

      srv.writeScript('b08-main-live', [
        {
          toolCall: {
            id: 'toolu_b08_main_live',
            name: 'Write',
            input: { file_path: liveOut, content: '(png)' },
            writePng: { path: liveOut, width: 56, height: 40, rgb: [0x02, 0x84, 0xc7] },
            result: `Wrote ${liveOut}`,
          },
        },
        { touchFile: 'b08-live-written.flag' },
        { waitFile: 'b08-live-release.flag', timeoutMs: 15_000 },
        { say: 'B08_MAIN_LIVE_DONE' },
      ]);
      const mChat = await srv.api('POST', '/api/chat', {
        sessionId: sessA.sid,
        cwd: ws.cwd,
        prompt: '主会话实时写盘 R361B_SCRIPT:b08-main-live',
        permissionMode: 'default',
      });
      assert.equal(mChat.status, 200, `主会话实时对话启动失败: ${mChat.text}`);
      const mSse = srv.openSse(mChat.json.pid);
      try {
        assert.ok(await waitFor(() => srv.hasCtl('b08-live-written.flag'), 15_000), '假 CLI 须已实时写出 live-delivered.png');
        // 实时运行期间即刻请求 liveOut -> 200
        const rLiveNow = await httpRaw(srv.port, { path: mediaUrl(liveOut, { sessionId: sessA.sid }) });
        assert.equal(rLiveNow.status, 200, `实时流运行期间 Write 产出单文件应立即可访问 200，实际 ${rLiveNow.status}: ${rLiveNow.text}`);
        srv.touchCtl('b08-live-release.flag');
        assert.ok(await mSse.waitEvent((e) => e && (e.type === 'done' || e.type === 'result'), 20_000), '主会话实时对话须完成');
      } finally {
        srv.touchCtl('b08-live-release.flag');
        mSse.close();
      }
      // 落盘结束后再次请求 -> 仍 200
      const rLiveAfter = await httpRaw(srv.port, { path: mediaUrl(liveOut, { sessionId: sessA.sid }) });
      assert.equal(rLiveAfter.status, 200, `落盘历史回放请求实时产物应持续 200，实际 ${rLiveAfter.status}`);
    }

    // 4) 已合法产出文件被删除后原父目录未变 -> 404 MEDIA_NOT_FOUND
    fs.unlinkSync(deliveredWrite);
    const rDeleted = await httpRaw(srv.port, { path: mediaUrl(deliveredWrite, { sessionId: sessA.sid }) });
    assertMediaError(rDeleted, 404, 'MEDIA_NOT_FOUND', { label: 'T03 已产出单文件删除后原父目录未变须返 404' });

    // 5) 父目录替换为软链指向其他私有目录 -> 403 MEDIA_FORBIDDEN（防范父目录换链攻击）
    fs.renameSync(dirSwap, dirSwapBackup);
    safeSymlink(dirSwapEvil, dirSwap, 'dir');
    const rSwapped = await httpRaw(srv.port, { path: mediaUrl(swapTarget, { sessionId: sessA.sid }) });
    assertMediaError(rSwapped, 403, 'MEDIA_FORBIDDEN', { label: 'T03 父目录替换为软链指向另一私有目录必须返 403' });
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T04 [B09] 本会话授权通道同样受敏感黑名单与 415 魔数校验约束
// ===========================================================================
test('T04 [B09] 本会话白名单授权通道严守受保护敏感目录 403 与伪装/空/恶意媒体 415 约束', async () => {
  const srv = await startIsolatedServer({ tag: 'b09-guard' });

  try {
    const ws = srv.createWorkspace('b09-ws');
    const pngBytes = makeSizedPng(32, 32, [0x99, 0x1b, 0x1b]);

    const sshFake = writeFileEnsure(path.join(srv.home, '.ssh', 'fake.png'), pngBytes);
    const guiFake = writeFileEnsure(path.join(srv.home, '.claude-gui', 'x.png'), pngBytes);
    const claudeFake = writeFileEnsure(path.join(srv.home, '.claude', 'x.png'), pngBytes);
    const gnupgFake = writeFileEnsure(path.join(srv.home, '.gnupg', 'x.png'), pngBytes);
    const awsFake = writeFileEnsure(path.join(srv.home, '.aws', 'x.png'), pngBytes);

    const disguiseDir = path.join(srv.outsideDir, 'b09-disguise');
    const fakeHtmlPng = writeFileEnsure(path.join(disguiseDir, 'fake-html.png'), makeHtmlPayload());
    const zeroPng = writeFileEnsure(path.join(disguiseDir, 'zero.png'), Buffer.alloc(0));
    const xxeSvg = writeFileEnsure(path.join(disguiseDir, 'xxe.svg'), makeXxeSvg());
    const oversizedSvg = writeFileEnsure(path.join(disguiseDir, 'oversized.svg'), makeOversizedSvg());

    const allTargets = [sshFake, guiFake, claudeFake, gnupgFake, awsFake, fakeHtmlPng, zeroPng, xxeSvg, oversizedSvg];
    const sess = srv.seedSession(ws, {
      title: 'B09敏感与伪装检验会话',
      turns: [
        {
          q: '尝试通过 Write 产出受保护目录与伪装媒体',
          tools: allTargets.map((f, i) => ({
            id: `toolu_b09_${i}`,
            name: i % 2 === 0 ? 'Write' : 'SendUserFile',
            input: { file_path: f, content: '(test)' },
            result: `Saved ${f}`,
          })),
          a: 'B09_DONE',
        },
      ],
    });

    for (const [desc, p] of [
      ['~/.ssh/fake.png', sshFake],
      ['~/.claude-gui/x.png', guiFake],
      ['~/.claude/x.png', claudeFake],
      ['~/.gnupg/x.png', gnupgFake],
      ['~/.aws/x.png', awsFake],
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const r = await httpRaw(srv.port, { method, path: mediaUrl(p, { sessionId: sess.sid }) });
        assertMediaError(r, 403, 'MEDIA_FORBIDDEN', { isHead: method === 'HEAD', label: `T04 敏感路径 ${desc} (${method})` });
      }
    }

    for (const [desc, p] of [
      ['HTML 伪装 .png', fakeHtmlPng],
      ['0 字节 .png', zeroPng],
      ['含 ENTITY XXE .svg', xxeSvg],
      ['超 2 MiB .svg', oversizedSvg],
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const r = await httpRaw(srv.port, { method, path: mediaUrl(p, { sessionId: sess.sid }) });
        assertMediaError(r, 415, 'MEDIA_CONTENT_MISMATCH', { isHead: method === 'HEAD', label: `T04 魔数拦截 ${desc} (${method})` });
      }
    }
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T05 [B10 API] 公网受限模式严格零信任与 6 类敏感目录全变形最先 403 LOCAL_ONLY
// ===========================================================================
test('T05 [B10] 公网受限模式拒绝系统临时目录与会话外部授权，6 类敏感目录全变形最先返 403 LOCAL_ONLY', async () => {
  const srv = await startIsolatedServer({ tag: 'b10-remote', enableFakeCloudflared: true });

  try {
    const ws = srv.createWorkspace('b10-ws');
    const pngBytes = makeSizedPng(48, 36, [0x16, 0xa3, 0x4a]);

    const wsOkPng = writeFileEnsure(path.join(ws.cwd, 'out', 'ws-ok.png'), pngBytes);
    const tmpOkPng = writeFileEnsure(path.join(srv.tmpDir, 'tmp-ok.png'), pngBytes);
    const outsideDelivered = writeFileEnsure(path.join(srv.outsideDir, 'b10-ext.png'), pngBytes);

    const guiPng = writeFileEnsure(path.join(srv.home, '.claude-gui', 'secret.png'), pngBytes);
    const sshPng = writeFileEnsure(path.join(srv.home, '.ssh', 'id.png'), pngBytes);
    const gnupgPng = writeFileEnsure(path.join(srv.home, '.gnupg', 'pub.png'), pngBytes);
    const awsDir = path.join(srv.home, '.aws');
    const awsPng = writeFileEnsure(path.join(awsDir, 'cred.png'), pngBytes);
    const claudePng = writeFileEnsure(path.join(srv.home, '.claude', 'cfg.png'), pngBytes);
    const claudeJson = path.join(srv.home, '.claude.json');

    // 工作区内软链：指向家目录（用于测试缺失敏感子目录）与悬空指向 ~/.ssh/missing.png
    const wsLinkHome = safeSymlink(srv.home, path.join(ws.cwd, 'link_to_home'), 'dir');
    const wsDanglingSsh = safeSymlink(path.join(srv.home, '.ssh', 'missing.png'), path.join(ws.cwd, 'dangling-ssh.png'), 'file');

    const sess = srv.seedSession(ws, {
      title: 'B10公网零信任会话',
      turns: [
        {
          q: '写入工作区外文件',
          tools: [
            { id: 'toolu_b10_ext', name: 'Write', input: { file_path: outsideDelivered, content: '(png)' }, result: `Wrote ${outsideDelivered}` },
          ],
          a: 'B10_READY',
        },
      ],
    });

    const tun = await srv.startTunnelAndLogin('standard', 'r361b-b10-api', 'R361B!Remote#2026', '203.0.113.61');
    const authHeaders = tun.headers();

    // ① 公网受限模式请求系统临时目录内合法 PNG -> 403 MEDIA_FORBIDDEN
    for (const method of ['GET', 'HEAD']) {
      const rTmp = await httpRaw(srv.port, { method, path: mediaUrl(tmpOkPng), headers: authHeaders });
      assertMediaError(rTmp, 403, 'MEDIA_FORBIDDEN', { isHead: method === 'HEAD', label: `T05 公网拒临时目录 (${method})` });
    }

    // ② 公网受限模式携带有效 sessionId 请求本会话写入的工作区外合法 PNG -> 403 MEDIA_FORBIDDEN
    for (const method of ['GET', 'HEAD']) {
      const rSess = await httpRaw(srv.port, {
        method,
        path: mediaUrl(outsideDelivered, { sessionId: sess.sid }),
        headers: authHeaders,
      });
      assertMediaError(rSess, 403, 'MEDIA_FORBIDDEN', { isHead: method === 'HEAD', label: `T05 公网拒会话单文件通道 (${method})` });
    }

    // ③ 6 类敏感目录全变形 -> 全部最先返 403 LOCAL_ONLY（无存在/缺失/400/404 差分）
    const homeBase = path.basename(srv.home);
    const localOnlyCases = [
      ['~/.claude-gui 存在', mediaUrl(guiPng)],
      ['~/.claude-gui 缺失', mediaUrl(path.join(srv.home, '.claude-gui', 'missing.png'))],
      ['~/.ssh 存在', mediaUrl(sshPng)],
      ['~/.ssh 缺失', mediaUrl(path.join(srv.home, '.ssh', 'missing.png'))],
      ['~/.gnupg 存在', mediaUrl(gnupgPng)],
      ['~/.aws 存在', mediaUrl(awsPng)],
      ['~/.claude 存在', mediaUrl(claudePng)],
      ['~/.claude.json 绝对路径', mediaUrl(claudeJson)],
      ['字面 ~/.ssh/id.png', mediaUrl('~/.ssh/id.png')],
      ['折叠字面 ~/./.ssh/id.png', mediaUrl('~/./.ssh/id.png')],
      [`折叠字面 ~/../${homeBase}/.ssh/id.png`, mediaUrl(`~/../${homeBase}/.ssh/id.png`)],
      ['字面 ~/.claude.json', mediaUrl('~/.claude.json')],
      ['经不存在中间目录 .. 折入 ~/.ssh', mediaUrl(path.join(srv.home, 'no_such_dir', '..', '.ssh', 'id.png'))],
      ['工作区软链指向家目录内缺失敏感子目录', mediaUrl(path.join(wsLinkHome, '.aws', 'missing_sub', 'cred.png'), { within: ws.cwd })],
      ['工作区内悬空软链指向 ~/.ssh/missing.png', mediaUrl(wsDanglingSsh, { within: ws.cwd })],
      ['敏感目录作为 within (~/.ssh)', mediaUrl(wsOkPng, { within: path.join(srv.home, '.ssh') })],
      ['敏感目录作为 within (~/.claude-gui)', mediaUrl(wsOkPng, { within: path.join(srv.home, '.claude-gui') })],
      ['敏感目录作为 within (~/.claude)', mediaUrl(wsOkPng, { within: path.join(srv.home, '.claude') })],
    ];

    for (const [desc, ep] of localOnlyCases) {
      for (const method of ['GET', 'HEAD']) {
        const r = await httpRaw(srv.port, { method, path: ep, headers: authHeaders });
        assertMediaError(r, 403, 'LOCAL_ONLY', { isHead: method === 'HEAD', label: `T05 公网敏感目录:${desc} (${method})` });
      }
    }

    // ④ 删掉 $HOME/.aws 验证工作区软链指向完全不存在的 .aws 目录同样返 403 LOCAL_ONLY（不泄存在性）
    rmDirSafe(awsDir);
    const rMissingAwsDir = await httpRaw(srv.port, {
      path: mediaUrl(path.join(wsLinkHome, '.aws', 'cred.png'), { within: ws.cwd }),
      headers: authHeaders,
    });
    assertMediaError(rMissingAwsDir, 403, 'LOCAL_ONLY', { label: 'T05 工作区软链指向不存在的 ~/.aws 目录须返 403 LOCAL_ONLY' });

    // ⑤ 正常已登记工作区内合法 PNG -> 200
    const rOk = await httpRaw(srv.port, { path: mediaUrl(wsOkPng, { within: ws.cwd }), headers: authHeaders });
    assert.equal(rOk.status, 200, `公网已认证访问已登记工作区正常媒体须返 200，实际 ${rOk.status}: ${rOk.text}`);
    assert.ok(rOk.body.equals(pngBytes), '公网工作区正常媒体字节须精确一致');
  } finally {
    await srv.stop();
  }
});
