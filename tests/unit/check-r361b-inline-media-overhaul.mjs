#!/usr/bin/env node
// r361b-inline-media-overhaul 聚焦白盒单元测试（纯逻辑与边界隔离，零外部网络、零主仓修改）
// 覆盖：
//   1. 后端策略与路径安全：6 类敏感目录全变形/字面 ~/ 折叠、公网受限零信任、祖先软链防逃逸复活、
//      共享临时根 $HOME 隔离优先于 MEDIA_UNSUPPORTED_TYPE、Windows 8.3 短名还原、
//      5 工具白名单会话单文件注册表（含 .. 拦截、已删 404、父目录换链 403、截断重写重扫、子代理 64→256 LRU、拒软链）；
//   2. 前端纯函数：Bash 占位符过滤不误伤真实 $/GUID、P5 废除、敏感 ~/、sessionId 仅本机+UUID 透传、
//      macOS /private/tmp 归一、三段不放大小图公式与全竖图 224px 行高、工作组提取（执行中不提前提取）、
//      引用计数 blob 池单飞复用与 authScopeKey 切域同步 revoke。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  collectLocalTmpdirRoots,
  hasDotDotRawSegment,
  isLiteralHomeTildeSensitivePath,
  isProtectedInlineMediaPath,
  normalizeRealPathForMatch,
  sortRootsByDepthDesc,
} from '../../server/utils/inline-media-policy.js';
import {
  ensureSessionMediaHydrated,
  extractDeliveryResultJsonPaths,
  extractWhitelistToolInputPaths,
  hasSessionMediaExpectedReal,
  hydrateSessionMediaFromRecords,
  isUuidSessionId,
  recordSessionMediaFromMessage,
  registerSessionFileLocator,
  registerSessionMediaPath,
  resetSessionMediaRegistryForTests,
} from '../../server/services/session-media-registry.js';
import { resolveInlineMediaRequest } from '../../server/routes/files.js';
import {
  ADAPTIVE_ROW_HEIGHT_DEFAULT,
  ADAPTIVE_ROW_HEIGHT_PORTRAIT,
  acquireInlineMediaBlob,
  clearInlineMediaCaches,
  computeAdaptiveImageCardSize,
  extractTurnGalleryItems,
  extractWorkGroupMediaItems,
  hasUnexpandedShellPlaceholder,
  invalidateInlineMediaCache,
  isSensitiveTildeMediaPath,
  normalizeMediaDedupeKey,
  parseChatMediaTarget,
  releaseInlineMediaBlob,
  resolveGalleryRowHeight,
  resolveTurnWorkGroups,
  syncInlineMediaAuthScope,
} from '../../client/src/utils/chatInlineMedia.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
]);

const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_B = '22222222-2222-4222-8222-222222222222';

console.log('r361b-inline-media-overhaul 白盒单元测试');

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r361b-unit-'));
const tmpBaseReal = fs.realpathSync(tmpBase);

try {
  // ── 1. 后端策略纯函数：6 类敏感目录变形、字面 ~/、原始 .. 段、深度排序 ─────────
  await test('策略纯函数: 6 类敏感目录全覆盖 + .claude.json 无条件匹配 + 字面 ~/ 双根折叠', () => {
    const fakeHome = '/Users/tester';
    const sensitiveCases = [
      '/Users/tester/.ssh/id_rsa.png',
      '/Users/tester/.gnupg/sec.png',
      '/Users/tester/.aws/creds.png',
      '/Users/tester/.claude/settings.png',
      '/Users/tester/.claude-gui/cache/a.png',
      '/Users/tester/.claude.json',
      '/Users/tester/.claude.json/sub.png',
    ];
    for (const p of sensitiveCases) {
      assert.equal(isProtectedInlineMediaPath(p, { home: fakeHome, plat: 'darwin' }), true, `expected protected: ${p}`);
    }
    assert.equal(isProtectedInlineMediaPath('/Users/tester/normal/chart.png', { home: fakeHome, plat: 'darwin' }), false);

    assert.equal(isLiteralHomeTildeSensitivePath('~/.ssh/key.png', { home: fakeHome }), true);
    assert.equal(isLiteralHomeTildeSensitivePath('~/foo/../.aws/credentials.png', { home: fakeHome }), true);
    assert.equal(isLiteralHomeTildeSensitivePath('~/.claude.json', { home: fakeHome }), true);
    assert.equal(isLiteralHomeTildeSensitivePath('~/pictures/ok.png', { home: fakeHome }), false);

    assert.equal(hasDotDotRawSegment('/a/b/../c.png'), true);
    assert.equal(hasDotDotRawSegment('C:\\a\\..\\b.png'), true);
    assert.equal(hasDotDotRawSegment('/a/..hidden.png'), false);

    const sorted = sortRootsByDepthDesc(['/tmp', '/tmp/a/b', '/tmp/a'], 'darwin');
    assert.deepEqual(sorted, ['/tmp/a/b', '/tmp/a', '/tmp']);
  });

  await test('策略纯函数: collectLocalTmpdirRoots 丢弃磁盘根目录并深度降序排列', () => {
    const roots = collectLocalTmpdirRoots({
      tmpdir: tmpBase,
      platform: process.platform,
    });
    assert.ok(roots.length >= 1);
    for (const r of roots) {
      assert.notEqual(r, '/');
    }
    const rootOnly = collectLocalTmpdirRoots({ tmpdir: '/', platform: 'win32' });
    assert.deepEqual(rootOnly, []);
    const winRootOnly = collectLocalTmpdirRoots({ tmpdir: 'C:\\', platform: 'win32' });
    assert.deepEqual(winRootOnly, []);
  });

  // ── 2. 后端 resolveInlineMediaRequest 核心安全边界 ─────────────────────────────
  await test('resolveInlineMediaRequest: 公网受限态 6 类敏感目录全变形最先返 403 LOCAL_ONLY（含字面 ~/ 早于 400）', async () => {
    const fakeHome = path.join(tmpBaseReal, 'home-remote');
    const ws = path.join(tmpBaseReal, 'ws-remote');
    fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.claude-gui'), { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    const sshPng = path.join(fakeHome, '.ssh', 'secret.png');
    const claudeJson = path.join(fakeHome, '.claude.json');
    fs.writeFileSync(sshPng, VALID_PNG);
    fs.writeFileSync(claudeJson, '{}');
    const linkToSsh = path.join(ws, 'hop-ssh');
    fs.symlinkSync(path.join(fakeHome, '.ssh'), linkToSsh);

    const common = {
      isLocal: false,
      home: fakeHome,
      uploadDir: '',
      hasWithin: true,
      rawWithin: ws,
      rawSessionId: SID_A,
      activeWorkspacesFn: () => [ws],
      savePathsFn: async () => [],
      checkRegisteredWorkspaceRootFn: async () => ({ ok: true, real: ws, lexical: ws, workspaceReal: ws }),
      ensureHomeRealFn: async () => ({ real: fakeHome, timedOut: false }),
    };

    // 字面 ~/ 敏感路径必须早于 400 返 403 LOCAL_ONLY
    const rTilde = await resolveInlineMediaRequest('~/.ssh/secret.png', common);
    assert.equal(rTilde.ok, false);
    assert.equal(rTilde.status, 403);
    assert.equal(rTilde.code, 'LOCAL_ONLY');

    const rTildeFold = await resolveInlineMediaRequest('~/docs/../.claude.json', common);
    assert.equal(rTildeFold.ok, false);
    assert.equal(rTildeFold.status, 403);
    assert.equal(rTildeFold.code, 'LOCAL_ONLY');

    // 不存在的敏感文件与非白名单扩展名同样最先 403 LOCAL_ONLY
    const rMissing = await resolveInlineMediaRequest(path.join(fakeHome, '.gnupg', 'nonexistent.txt'), common);
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.status, 403);
    assert.equal(rMissing.code, 'LOCAL_ONLY');

    // 工作区内软链指向敏感目录 -> 最先 403 LOCAL_ONLY
    const rSym = await resolveInlineMediaRequest(path.join(linkToSsh, 'secret.png'), common);
    assert.equal(rSym.ok, false);
    assert.equal(rSym.status, 403);
    assert.equal(rSym.code, 'LOCAL_ONLY');

    // 公网受限关闭通道 ④（tmp）与通道 ⑤（sessionId），即便已登记也不放行
    resetSessionMediaRegistryForTests();
    const tmpImg = path.join(tmpBaseReal, 'remote-tmp.png');
    fs.writeFileSync(tmpImg, VALID_PNG);
    await registerSessionMediaPath(SID_A, tmpImg, { cwd: ws, home: fakeHome });
    const rRemoteTmp = await resolveInlineMediaRequest(tmpImg, {
      ...common,
      tmpdirFn: () => tmpBaseReal,
    });
    assert.equal(rRemoteTmp.ok, false);
    assert.equal(rRemoteTmp.status, 403);
    assert.equal(rRemoteTmp.code, 'MEDIA_FORBIDDEN');
  });

  await test('resolveInlineMediaRequest: 通道 ① 祖先软链跳出工作区禁跌入通道 ④/⑤ 复活（直接 403 MEDIA_FORBIDDEN）', async () => {
    const fakeHome = path.join(tmpBaseReal, 'home-anc');
    const ws = path.join(tmpBaseReal, 'ws-anc');
    const outTmp = path.join(tmpBaseReal, 'tmp-anc');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outTmp, { recursive: true });
    const realFile = path.join(outTmp, 'escape.png');
    fs.writeFileSync(realFile, VALID_PNG);
    const ancLink = path.join(ws, 'escape-dir');
    fs.symlinkSync(outTmp, ancLink);

    resetSessionMediaRegistryForTests();
    await registerSessionMediaPath(SID_A, realFile, { cwd: ws, home: fakeHome });

    // 经工作区祖先软链访问位于 tmp 且已在通道 ⑤ 登记的目标 -> 绝不经通道 ④/⑤ 复活，必返 403
    const res = await resolveInlineMediaRequest(path.join(ancLink, 'escape.png'), {
      hasWithin: true,
      rawWithin: ws,
      rawSessionId: SID_A,
      isLocal: true,
      home: fakeHome,
      uploadDir: '',
      tmpdirFn: () => outTmp,
      activeWorkspacesFn: () => [ws],
      savePathsFn: async () => [],
      checkRegisteredWorkspaceRootFn: async () => ({ ok: true, real: ws, lexical: ws, workspaceReal: ws }),
      ensureHomeRealFn: async () => ({ real: fakeHome, timedOut: false }),
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    assert.equal(res.code, 'MEDIA_FORBIDDEN');
  });

  await test('resolveInlineMediaRequest: 通道 ④ 共享临时根含 $HOME 时跳过 $HOME 子树且优先于 MEDIA_UNSUPPORTED_TYPE', async () => {
    const sharedRoot = path.join(tmpBaseReal, 'shared-tmp');
    const fakeHome = path.join(sharedRoot, 'home-inside-tmp');
    const ws = path.join(tmpBaseReal, 'ws-shared');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    const homeSecretTxt = path.join(fakeHome, 'notes.txt');
    const homeSecretPng = path.join(fakeHome, 'priv.png');
    const siblingTmpPng = path.join(sharedRoot, 'ok-tmp.png');
    fs.writeFileSync(homeSecretTxt, 'secret');
    fs.writeFileSync(homeSecretPng, VALID_PNG);
    fs.writeFileSync(siblingTmpPng, VALID_PNG);

    const common = {
      hasWithin: true,
      rawWithin: ws,
      isLocal: true,
      home: fakeHome,
      uploadDir: '',
      tmpdirFn: () => sharedRoot,
      activeWorkspacesFn: () => [ws],
      savePathsFn: async () => [],
      checkRegisteredWorkspaceRootFn: async () => ({ ok: true, real: ws, lexical: ws, workspaceReal: ws }),
      ensureHomeRealFn: async () => ({ real: fakeHome, timedOut: false }),
    };

    // 非媒体后缀位于 $HOME 子树内 -> 绝不能先报 415 MEDIA_UNSUPPORTED_TYPE，必须跳过共享临时根最终返 403
    const rTxt = await resolveInlineMediaRequest(homeSecretTxt, common);
    assert.equal(rTxt.ok, false);
    assert.equal(rTxt.status, 403);
    assert.equal(rTxt.code, 'MEDIA_FORBIDDEN');

    const rPng = await resolveInlineMediaRequest(homeSecretPng, common);
    assert.equal(rPng.ok, false);
    assert.equal(rPng.status, 403);
    assert.equal(rPng.code, 'MEDIA_FORBIDDEN');

    // 同共享临时根但位于 $HOME 之外的普通媒体 -> 通道 ④ 放行 200
    const rOk = await resolveInlineMediaRequest(siblingTmpPng, common);
    assert.equal(rOk.ok, true);
    assert.equal(rOk.spec.ext, 'png');
  });

  await test('resolveInlineMediaRequest: 通道 ⑤ 单文件严格核验（本机+UUID、已删 404、换链 403、跨会话隔离）', async () => {
    const fakeHome = path.join(tmpBaseReal, 'home-ch5');
    const ws = path.join(tmpBaseReal, 'ws-ch5');
    const extDir = path.join(tmpBaseReal, 'ext-ch5');
    const swapTarget = path.join(tmpBaseReal, 'ext-ch5-swap');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(swapTarget, { recursive: true });

    const okPng = path.join(extDir, 'delivered.png');
    const sibPng = path.join(extDir, 'sibling.png');
    const delPng = path.join(extDir, 'deleted.png');
    fs.writeFileSync(okPng, VALID_PNG);
    fs.writeFileSync(sibPng, VALID_PNG);
    fs.writeFileSync(delPng, VALID_PNG);

    resetSessionMediaRegistryForTests();
    await registerSessionMediaPath(SID_A, okPng, { cwd: ws, home: fakeHome });
    await registerSessionMediaPath(SID_A, delPng, { cwd: ws, home: fakeHome });
    fs.unlinkSync(delPng);

    const common = {
      hasWithin: true,
      rawWithin: ws,
      isLocal: true,
      home: fakeHome,
      uploadDir: '',
      // 传入独立空 tmpdir，隔离通道 ④
      tmpdirFn: () => path.join(tmpBaseReal, 'unused-tmp-ch5'),
      activeWorkspacesFn: () => [ws],
      savePathsFn: async () => [],
      checkRegisteredWorkspaceRootFn: async () => ({ ok: true, real: ws, lexical: ws, workspaceReal: ws }),
      ensureHomeRealFn: async () => ({ real: fakeHome, timedOut: false }),
    };

    // 1) 已登记单文件 -> ok: true
    const rOk = await resolveInlineMediaRequest(okPng, { ...common, rawSessionId: SID_A });
    assert.equal(rOk.ok, true);
    assert.equal(rOk.spec.ext, 'png');

    // 2) 同父目录未登记兄弟文件 -> 403
    const rSib = await resolveInlineMediaRequest(sibPng, { ...common, rawSessionId: SID_A });
    assert.equal(rSib.ok, false);
    assert.equal(rSib.status, 403);
    assert.equal(rSib.code, 'MEDIA_FORBIDDEN');

    // 3) 跨会话 B 访问会话 A 的授权文件 -> 403
    const rOtherSid = await resolveInlineMediaRequest(okPng, { ...common, rawSessionId: SID_B });
    assert.equal(rOtherSid.ok, false);
    assert.equal(rOtherSid.status, 403);
    assert.equal(rOtherSid.code, 'MEDIA_FORBIDDEN');

    // 4) 非 UUID sessionId -> 403
    const rBadSid = await resolveInlineMediaRequest(okPng, { ...common, rawSessionId: 'not-a-uuid' });
    assert.equal(rBadSid.ok, false);
    assert.equal(rBadSid.status, 403);

    // 5) 已删除授权文件（父目录完好） -> 404 MEDIA_NOT_FOUND
    const rDel = await resolveInlineMediaRequest(delPng, { ...common, rawSessionId: SID_A });
    assert.equal(rDel.ok, false);
    assert.equal(rDel.status, 404);
    assert.equal(rDel.code, 'MEDIA_NOT_FOUND');

    // 6) 删除后把父目录替换成软链 -> 绝不能误报 404，必须 403 MEDIA_FORBIDDEN
    const subDir = path.join(extDir, 'replaceable');
    fs.mkdirSync(subDir, { recursive: true });
    const subFile = path.join(subDir, 'pic.png');
    fs.writeFileSync(subFile, VALID_PNG);
    await registerSessionMediaPath(SID_A, subFile, { cwd: ws, home: fakeHome });
    fs.rmSync(subDir, { recursive: true, force: true });
    fs.symlinkSync(swapTarget, subDir);
    const rSwap = await resolveInlineMediaRequest(subFile, { ...common, rawSessionId: SID_A });
    assert.equal(rSwap.ok, false);
    assert.equal(rSwap.status, 403);
    assert.equal(rSwap.code, 'MEDIA_FORBIDDEN');
  });

  await test('resolveInlineMediaRequest: 模拟 Windows 8.3 短名还原（win32 平台敏感目录短名拦截 + 授权单文件短名放行）', async () => {
    const fakeWinHome = 'C:\\Users\\tester';
    const winWs = 'C:\\work\\proj';
    const longDir = 'C:\\Program Files Long';
    const shortDir = 'C:\\PROGRA~1';
    const sshDir = 'C:\\Users\\tester\\.ssh';
    const shortSsh = 'C:\\Users\\tester\\SSH~1';
    const targetPng = 'C:\\Program Files Long\\chart.png';
    const shortTargetPng = 'C:\\PROGRA~1\\chart.png';
    const sshPng = 'C:\\Users\\tester\\.ssh\\k.png';
    const shortSshPng = 'C:\\Users\\tester\\SSH~1\\k.png';

    const dirStat = { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, dev: 1, ino: 100, size: 0, mtimeMs: 1000 };
    const fileStat = { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, dev: 1, ino: 202, size: VALID_PNG.length, mtimeMs: 1000 };
    const rpMap = new Map([
      ['c:\\users', 'C:\\Users'],
      ['c:\\users\\tester', fakeWinHome],
      ['c:\\users\\tester\\ssh~1', sshDir],
      ['c:\\users\\tester\\.ssh', sshDir],
      ['c:\\users\\tester\\ssh~1\\k.png', sshPng],
      ['c:\\users\\tester\\.ssh\\k.png', sshPng],
      ['c:\\progra~1', longDir],
      ['c:\\program files long', longDir],
      ['c:\\progra~1\\chart.png', targetPng],
      ['c:\\program files long\\chart.png', targetPng],
    ]);
    const fakeRealpathOutcome = async (p) => {
      const hit = rpMap.get(String(p).toLowerCase());
      return hit ? { real: hit } : { code: 'ENOENT' };
    };
    const fakeStat = async (p) => {
      const low = String(p).toLowerCase();
      if (low.endsWith('.png')) return fileStat;
      if (rpMap.has(low)) return dirStat;
      const e = new Error('ENOENT');
      e.code = 'ENOENT';
      throw e;
    };

    const expectedRealKey = normalizeRealPathForMatch(targetPng, 'win32');
    const stubSessionReg = {
      isUuidSessionId: () => true,
      awaitInFlightSessionMedia: async () => {},
      ensureSessionMediaHydrated: async () => {},
      hasSessionMediaExpectedReal: (sid, key) => sid === SID_A && key === expectedRealKey,
    };

    const baseOpts = {
      platform: 'win32',
      hasWithin: true,
      rawWithin: winWs,
      home: fakeWinHome,
      uploadDir: '',
      tmpdirFn: () => 'C:\\Windows\\Temp',
      activeWorkspacesFn: () => [winWs],
      savePathsFn: async () => [],
      checkRegisteredWorkspaceRootFn: async () => ({ ok: true, real: winWs, lexical: winWs, workspaceReal: winWs }),
      ensureHomeRealFn: async () => ({ real: fakeWinHome, timedOut: false }),
      realpathOutcomeFn: fakeRealpathOutcome,
      lstatFn: fakeStat,
      statFn: fakeStat,
      sessionMediaRegistry: stubSessionReg,
    };

    // 1) 公网受限态 Windows 8.3 短名指向 .ssh -> 逐段 realpath 还原并最先返 403 LOCAL_ONLY
    const rSsh = await resolveInlineMediaRequest(shortSshPng, {
      ...baseOpts,
      isLocal: false,
    });
    assert.equal(rSsh.ok, false);
    assert.equal(rSsh.status, 403);
    assert.equal(rSsh.code, 'LOCAL_ONLY');

    // 2) 本机通道 ⑤ 登记长路径，经短路径访问 -> 还原后精确命中 expectedReal 返回 ok: true
    const rOk = await resolveInlineMediaRequest(shortTargetPng, {
      ...baseOpts,
      isLocal: true,
      rawSessionId: SID_A,
    });
    assert.equal(rOk.ok, true);
    assert.equal(rOk.spec.ext, 'png');
  });

  // ── 3. session-media-registry 5 工具白名单、截断重写与子代理 64→256 LRU ────────
  await test('session-media-registry: 严格 5 工具白名单、拒 Read/Bash、拒 .. 原始入参、截断重写重扫与子代理 64 截断', async () => {
    assert.equal(isUuidSessionId(SID_A), true);
    assert.equal(isUuidSessionId('not-uuid'), false);

    assert.deepEqual(extractWhitelistToolInputPaths('Write', { file_path: '/a/1.png' }), ['/a/1.png']);
    assert.deepEqual(extractWhitelistToolInputPaths('Edit', { file_path: '/a/2.png' }), ['/a/2.png']);
    assert.deepEqual(extractWhitelistToolInputPaths('MultiEdit', { file_path: '/a/3.png' }), ['/a/3.png']);
    assert.deepEqual(extractWhitelistToolInputPaths('SendUserFile', { file_path: '/a/4.png' }), ['/a/4.png']);
    assert.deepEqual(extractWhitelistToolInputPaths('present_files', { files: ['/a/5.png', { path: '/a/6.png' }] }), ['/a/5.png', '/a/6.png']);
    assert.deepEqual(extractWhitelistToolInputPaths('Read', { file_path: '/a/read.png' }), []);
    assert.deepEqual(extractWhitelistToolInputPaths('Bash', { command: 'echo /a/bash.png' }), []);

    assert.deepEqual(
      extractDeliveryResultJsonPaths(JSON.stringify({ file_path: '/a/r1.png', files: [{ path: '/a/r2.png' }] })),
      ['/a/r1.png', '/a/r2.png'],
    );
    assert.deepEqual(extractDeliveryResultJsonPaths('Wrote /a/plain-text.png'), []);

    const regDir = path.join(tmpBaseReal, 'reg-test');
    const sessDir = path.join(regDir, 'sessions');
    const subDir = path.join(sessDir, SID_A, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const goodPng = path.join(regDir, 'good.png');
    const dotDotPng = path.join(regDir, 'dotdot.png');
    const readPng = path.join(regDir, 'read-only.png');
    const newAfterTruncPng = path.join(regDir, 'after-trunc.png');
    fs.writeFileSync(goodPng, VALID_PNG);
    fs.writeFileSync(dotDotPng, VALID_PNG);
    fs.writeFileSync(readPng, VALID_PNG);
    fs.writeFileSync(newAfterTruncPng, VALID_PNG);

    const mainJsonl = path.join(sessDir, `${SID_A}.jsonl`);
    const errPng = path.join(regDir, 'errored-write.png');
    fs.writeFileSync(errPng, VALID_PNG);
    const makeClosedPair = (id, name, input, isError = false) => [
      JSON.stringify({
        type: 'assistant',
        cwd: regDir,
        message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
      }),
      JSON.stringify({
        type: 'user',
        cwd: regDir,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: isError ? 'err' : 'ok' }] },
      }),
    ];
    const lines1 = [
      JSON.stringify({ type: 'user', cwd: regDir, message: { role: 'user', content: 'hi' } }),
      ...makeClosedPair('tu1', 'Write', { file_path: goodPng }),
      ...makeClosedPair('tu2', 'Write', { file_path: `${regDir}/sub/../dotdot.png` }),
      ...makeClosedPair('tu3', 'Read', { file_path: readPng }),
      ...makeClosedPair('tu4', 'Write', { file_path: errPng }, true),
    ];
    fs.writeFileSync(mainJsonl, `${lines1.join('\n')}\n`, 'utf8');

    // 在 subagents/ 放入 70 个子代理文件（每个写 1 张不同图）+ 1 个指向外部的软链子代理（必须被拒）
    const subPngs = [];
    const baseTime = Date.now() - 120_000;
    for (let i = 0; i < 70; i += 1) {
      const p = path.join(regDir, `sub-${String(i).padStart(2, '0')}.png`);
      fs.writeFileSync(p, VALID_PNG);
      subPngs.push(p);
      const sf = path.join(subDir, `agent-${String(i).padStart(2, '0')}.jsonl`);
      fs.writeFileSync(sf, `${makeClosedPair(`stu_${i}`, 'Write', { file_path: p }).join('\n')}\n`, 'utf8');
      const mt = new Date(baseTime + i * 1000);
      fs.utimesSync(sf, mt, mt);
    }
    const symTargetJsonl = path.join(regDir, 'external-agent.jsonl');
    const symPng = path.join(regDir, 'from-symlink-subagent.png');
    fs.writeFileSync(symPng, VALID_PNG);
    fs.writeFileSync(symTargetJsonl, `${makeClosedPair('stu_sym', 'Write', { file_path: symPng }).join('\n')}\n`, 'utf8');
    fs.symlinkSync(symTargetJsonl, path.join(subDir, 'agent-symlink.jsonl'));

    resetSessionMediaRegistryForTests();
    registerSessionFileLocator(async (sid) => (sid === SID_A ? mainJsonl : null));
    await ensureSessionMediaHydrated(SID_A, { home: tmpBaseReal });

    assert.equal(hasSessionMediaExpectedReal(SID_A, normalizeRealPathForMatch(goodPng)), true);
    assert.equal(hasSessionMediaExpectedReal(SID_A, normalizeRealPathForMatch(dotDotPng)), false, '含 .. 原始段不得登记');
    assert.equal(hasSessionMediaExpectedReal(SID_A, normalizeRealPathForMatch(readPng)), false, 'Read 不在白名单');
    assert.equal(hasSessionMediaExpectedReal(SID_A, normalizeRealPathForMatch(errPng)), false, '失败工具结果不得登记');
    assert.equal(hasSessionMediaExpectedReal(SID_A, normalizeRealPathForMatch(symPng)), false, '软链子代理文件必须被拒');
    // 最新 64 份（索引 6..69）入选，最旧 6 份（索引 0..5）被截断
    assert.equal(hasSessionMediaExpectedReal(SID_A, normalizeRealPathForMatch(subPngs[69])), true);
    assert.equal(hasSessionMediaExpectedReal(SID_A, normalizeRealPathForMatch(subPngs[6])), true);
    assert.equal(hasSessionMediaExpectedReal(SID_A, normalizeRealPathForMatch(subPngs[0])), false);

    // 截断重写主 jsonl（体积变短）-> 自动重置水印从 0 重扫登记新文件
    fs.writeFileSync(mainJsonl, `${makeClosedPair('tu_new', 'Write', { file_path: newAfterTruncPng }).join('\n')}\n`, 'utf8');
    await ensureSessionMediaHydrated(SID_A, { home: tmpBaseReal });
    assert.equal(hasSessionMediaExpectedReal(SID_A, normalizeRealPathForMatch(newAfterTruncPng)), true);

    // 轨 A 实时流：init 之前暂存在 slot，绑定 sessionId 并收到 tool_result 后自动登记
    const livePng = path.join(regDir, 'live-stream.png');
    fs.writeFileSync(livePng, VALID_PNG);
    const fakeSlot = { sessionId: null, cwd: regDir };
    recordSessionMediaFromMessage(fakeSlot, {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu_live', name: 'Write', input: { file_path: livePng } }] },
    });
    recordSessionMediaFromMessage(fakeSlot, {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu_live', is_error: false, content: 'ok' }] },
    });
    fakeSlot.sessionId = SID_B;
    recordSessionMediaFromMessage(fakeSlot, { type: 'system', subtype: 'init', session_id: SID_B });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(hasSessionMediaExpectedReal(SID_B, normalizeRealPathForMatch(livePng)), true);

    // hydrateSessionMediaFromRecords 直接水合同样过滤 Read
    hydrateSessionMediaFromRecords(SID_B, [
      { type: 'assistant', cwd: regDir, message: { content: [{ type: 'tool_use', id: 'tu_h1', name: 'Read', input: { file_path: readPng } }] } },
    ], { home: tmpBaseReal });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(hasSessionMediaExpectedReal(SID_B, normalizeRealPathForMatch(readPng)), false);
  });

  // ── 4. 前端纯函数：占位符过滤、敏感 ~/、sessionId 门禁、P5 废除 ───────────────
  await test('前端纯函数: hasUnexpandedShellPlaceholder 拦截 Bash 未展开变量/通配符，Write 放行真实 $ 与 GUID 大括号', () => {
    for (const bad of [
      '/tmp/$OUT/chart.png',
      '${OUTPUT_DIR}/a.png',
      '%TEMP%\\a.png',
      '!OUT_DIR!\\a.png',
      '$(pwd)/out.png',
      '`pwd`/out.png',
      '/tmp/{output}/pic.png',
      '/tmp/frame_*.png',
      '~/out/pic.png',
    ]) {
      assert.equal(hasUnexpandedShellPlaceholder(bad), true, `should reject bash placeholder: ${bad}`);
    }
    assert.equal(hasUnexpandedShellPlaceholder('/ws/normal-file_2026.png'), false);

    // 结构化工具（Write / SendUserFile）绝不走 Bash 占位符过滤器，确保真实文件名 price_$100.png 与 {GUID} 完整保留
    const structuredTurn = {
      uuid: 't-structured-real-names',
      timestamp: new Date().toISOString(),
      blocks: [
        {
          type: 'tool_use',
          toolCall: {
            id: 'tu_w_dollar',
            name: 'Write',
            input: { file_path: '/ws/out/price_$100.png', content: '(png)' },
            result: { content: 'ok' },
          },
        },
        {
          type: 'tool_use',
          toolCall: {
            id: 'tu_w_guid',
            name: 'SendUserFile',
            input: { file_path: '/ws/out/report_{550e8400-e29b-41d4-a716-446655440000}.png' },
            result: { content: 'ok' },
          },
        },
      ],
    };
    const items = extractTurnGalleryItems(structuredTurn, { workspaceRoot: '/ws', sessionId: SID_A, isRestricted: false });
    assert.deepEqual(
      items.map((x) => x.path),
      ['/ws/out/price_$100.png', '/ws/out/report_{550e8400-e29b-41d4-a716-446655440000}.png'],
    );
  });

  await test('前端纯函数: isSensitiveTildeMediaPath + parseChatMediaTarget 仅纯本机透传 UUID sessionId + macOS 归一', () => {
    assert.equal(isSensitiveTildeMediaPath('~/.ssh/id.png'), true);
    assert.equal(isSensitiveTildeMediaPath('~/a/../.claude-gui/x.png'), true);
    assert.equal(isSensitiveTildeMediaPath('~/.claude.json'), true);
    assert.equal(isSensitiveTildeMediaPath('~/Desktop/demo.png'), false);

    const localOk = parseChatMediaTarget('/outside/a.png', {
      workspaceRoot: '/ws',
      sessionId: SID_A,
      isRestricted: false,
    });
    assert.equal(localOk.kind, 'local');
    assert.ok(localOk.streamUrl.includes(`sessionId=${SID_A}`));

    const restricted = parseChatMediaTarget('/outside/a.png', {
      workspaceRoot: '/ws',
      sessionId: SID_A,
      isRestricted: true,
    });
    assert.equal(restricted.kind, 'local');
    assert.ok(!restricted.streamUrl.includes('sessionId='));

    const badUuid = parseChatMediaTarget('/outside/a.png', {
      workspaceRoot: '/ws',
      sessionId: 'invalid-sid',
      isRestricted: false,
    });
    assert.ok(!badUuid.streamUrl.includes('sessionId='));

    assert.equal(
      normalizeMediaDedupeKey('/private/tmp/demo.png'),
      normalizeMediaDedupeKey('/tmp/demo.png'),
    );
    assert.equal(
      normalizeMediaDedupeKey('/private/var/folders/x/a.png'),
      normalizeMediaDedupeKey('/var/folders/x/a.png'),
    );
  });

  await test('前端纯函数: extractTurnGalleryItems 废除 Bash P5 并过滤 Bash 占位符，保留白名单工具标注', () => {
    const turn = {
      uuid: 't-bash',
      timestamp: new Date().toISOString(),
      blocks: [
        {
          type: 'tool_use',
          toolCall: {
            id: 'tu_bash_1',
            name: 'Bash',
            input: { command: 'cp /ws/out/$IMG.png /ws/out/real.png && echo /ws/out/${OUT}.png /ws/out/p5-only.png' },
            result: { content: 'done /ws/out/$IMG.png /ws/out/stdout-only.png' },
          },
        },
        {
          type: 'tool_use',
          toolCall: {
            id: 'tu_write_1',
            name: 'Write',
            input: { file_path: '/ws/out/delivered.png', content: '(png)' },
            result: { content: 'Wrote /ws/out/delivered.png' },
          },
        },
      ],
    };
    const items = extractTurnGalleryItems(turn, { workspaceRoot: '/ws', sessionId: SID_A, isRestricted: false });
    const paths = items.map((x) => x.path);
    assert.ok(paths.includes('/ws/out/delivered.png'));
    assert.ok(paths.includes('/ws/out/real.png'));
    assert.ok(!paths.some((p) => p.includes('$IMG') || p.includes('${OUT}')), '占位符路径不得入队');
    assert.ok(!paths.includes('/ws/out/p5-only.png'), 'echo 裸提 P5 应已废除');

    const writeItem = items.find((x) => x.path === '/ws/out/delivered.png');
    assert.equal(writeItem.isWhitelistDeliveryTool, true);
    assert.equal(writeItem.fromBashHeuristic, false);
    const bashItem = items.find((x) => x.path === '/ws/out/real.png');
    assert.equal(bashItem.fromBashHeuristic, true);
    assert.equal(bashItem.isWhitelistDeliveryTool, false);
  });

  // ── 5. 前端纯函数：三段不放大自适应公式、全竖图 224px、工作组提取、引用计数 blob 池 ──
  await test('前端纯函数: computeAdaptiveImageCardSize 三段不放大公式与 resolveGalleryRowHeight', () => {
    // 1) 小图绝不放大（96×64、48×32）
    const s96 = computeAdaptiveImageCardSize(96, 64);
    assert.equal(s96.cardW, 112); // 卡框最小宽 112px，图片本体 natural-contain 不放大
    assert.equal(s96.boxH, 96);   // 卡框最小高 96px
    assert.equal(s96.fit, 'natural-contain');

    const s160 = computeAdaptiveImageCardSize(160, 120);
    assert.equal(s160.cardW, 160);
    assert.equal(s160.boxH, 120);
    assert.equal(s160.fit, 'natural-contain');

    // 2) 常规横图 800×600 (ratio=1.333) -> 267×200 exact
    const sNormal = computeAdaptiveImageCardSize(800, 600);
    assert.equal(sNormal.cardW, Math.round((800 / 600) * 200));
    assert.equal(sNormal.boxH, 200);
    assert.equal(sNormal.fit, 'exact');

    // 3) 极宽长条 1600×200 (ratio=8.0 > 2.2) -> 440×200 cover-center
    const sWide = computeAdaptiveImageCardSize(1600, 200);
    assert.equal(sWide.cardW, 440);
    assert.equal(sWide.boxH, 200);
    assert.equal(sWide.fit, 'cover-center');

    // 4) 极长竖图 300×1200 (ratio=0.25 < 0.56) -> 112×200 cover-top
    const sTall = computeAdaptiveImageCardSize(300, 1200);
    assert.equal(sTall.cardW, 112);
    assert.equal(sTall.boxH, 200);
    assert.equal(sTall.fit, 'cover-top');

    // 5) 全竖图目标行高 224px，混排目标行高 200px
    assert.equal(resolveGalleryRowHeight([{ nw: 300, nh: 600 }, { nw: 400, nh: 800 }]), ADAPTIVE_ROW_HEIGHT_PORTRAIT);
    assert.equal(resolveGalleryRowHeight([{ nw: 300, nh: 600 }, { nw: 800, nh: 600 }]), ADAPTIVE_ROW_HEIGHT_DEFAULT);
    assert.equal(resolveGalleryRowHeight([]), ADAPTIVE_ROW_HEIGHT_DEFAULT);
  });

  await test('前端纯函数: resolveTurnWorkGroups + extractWorkGroupMediaItems 执行中工具绝不提前提取', () => {
    const turn = {
      uuid: 't-wg',
      blocks: [
        { type: 'tool_use', toolCall: { id: 'tc_pending', name: 'Write', input: { file_path: '/ws/pending.png' }, result: null } },
        { type: 'tool_use', toolCall: { id: 'tc_done_1', name: 'Write', input: { file_path: '/ws/done-1.png' }, result: { content: 'ok' } } },
        { type: 'tool_use', toolCall: { id: 'tc_done_2', name: 'Read', input: { file_path: '/ws/done-2.png' }, result: { content: 'ok' } } },
        { type: 'text', content: 'finished' },
      ],
    };
    const groups = resolveTurnWorkGroups(turn);
    assert.equal(groups.length, 1);
    const items = extractWorkGroupMediaItems(groups[0].items, { workspaceRoot: '/ws', sessionId: SID_A, isRestricted: false });
    assert.deepEqual(items.map((x) => x.path), ['/ws/done-1.png', '/ws/done-2.png']);
  });

  await test('前端纯函数: 引用计数 blob 池单飞并发复用、非零不 revoke 与切域立即同步 revoke', async () => {
    clearInlineMediaCaches();
    syncInlineMediaAuthScope('scope-local');

    const origFetch = globalThis.fetch;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;

    let fetchCount = 0;
    let blobSeq = 0;
    const revoked = [];
    globalThis.fetch = async () => {
      fetchCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'image/png' }),
        blob: async () => new Blob([VALID_PNG], { type: 'image/png' }),
      };
    };
    URL.createObjectURL = () => `blob:test-${++blobSeq}`;
    URL.revokeObjectURL = (u) => { revoked.push(u); };

    try {
      const url = '/api/files/inline-media?path=%2Fws%2Fpool.png&within=%2Fws';
      // 并发 2 次 acquire 复用同 1 次 fetch 与同 1 个 blob URL
      const [a, b] = await Promise.all([
        acquireInlineMediaBlob(url, { authScopeKey: 'scope-local' }),
        acquireInlineMediaBlob(url, { authScopeKey: 'scope-local' }),
      ]);
      assert.equal(fetchCount, 1);
      assert.equal(a.ok, true);
      assert.equal(a.src, b.src);

      // 释放 1 份，仍有 1 份持有 -> 绝不 revoke
      releaseInlineMediaBlob(url, { authScopeKey: 'scope-local', graceMs: 30 });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(revoked.length, 0);

      // 切 authScopeKey -> 立即同步 revoke（不残留旧域 URL）
      syncInlineMediaAuthScope('scope-remote');
      assert.deepEqual(revoked, [a.src]);
    } finally {
      globalThis.fetch = origFetch;
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      clearInlineMediaCaches();
    }
  });

  await test('视口懒探测防回归: ChatInlineMedia 屏外订阅严守 shouldProbe 门控且首帧 rAF/零高容器防护就位', () => {
    const src = fs.readFileSync(path.resolve('client/src/components/ChatInlineMedia.jsx'), 'utf8');
    // 1) WorkGroupMediaStrip 与 ChatInlineMediaGallery 的 subscribeInlineMediaKey 必须受 shouldProbe 门控
    assert.match(
      src,
      /if\s*\(\s*!ctx\?\.enabled\s*\|\|\s*!ctx\.shouldProbe\s*\|\|\s*localCandidates\.length === 0\s*\)\s*return undefined;[\s\S]{0,220}subscribeInlineMediaKey/,
      'WorkGroupMediaStrip 的 subscribeInlineMediaKey 必须受 ctx.shouldProbe 门控',
    );
    assert.match(
      src,
      /if\s*\(\s*!shouldProbe\s*\|\|\s*localCandidates\.length === 0\s*\)\s*return undefined;[\s\S]{0,220}subscribeInlineMediaKey/,
      'ChatInlineMediaGallery 的 subscribeInlineMediaKey 必须受 shouldProbe 门控',
    );
    // 2) useTurnViewportReveal 零高/零宽容器防护与首帧 rAF 错开滚底
    assert.match(src, /rect\.width <= 0 \|\| rect\.height <= 0/, 'checkRect 须过滤零宽/零高未布局节点');
    assert.match(src, /armRafId = window\.requestAnimationFrame\(/, 'useTurnViewportReveal 须延后 1 帧挂接 IO 避开首帧 scrollTop=0');
  });

  // ── 6. R1 安全审计返修专项白盒单测（5 项重要 + 3 项建议） ──────────────────────
  await test('安全审计[重要-4]: isLiteralHomeTildeSensitivePath 与公网阶段 1 拦截 ~// 与 ~\\\\ 连续斜杠变形', async () => {
    const fakeHome = path.join(tmpBaseReal, 'home-tilde-dup');
    const ws = path.join(tmpBaseReal, 'ws-tilde-dup');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });

    const posixVariants = [
      '~//.ssh/id.png',
      '~///.ssh/id.png',
      '~\\.ssh\\id.png',
      '~\\\\.ssh\\id.png',
      '~\\/.ssh/id.png',
      '~///foo/../.aws/creds.png',
      '~//.claude.json',
    ];
    for (const p of posixVariants) {
      assert.equal(isLiteralHomeTildeSensitivePath(p, { home: fakeHome, platform: 'darwin' }), true, `darwin 须拦截: ${p}`);
      const res = await resolveInlineMediaRequest(p, {
        hasWithin: true,
        rawWithin: ws,
        isLocal: false,
        home: fakeHome,
        uploadDir: '',
        activeWorkspacesFn: () => [ws],
        savePathsFn: async () => [],
        checkRegisteredWorkspaceRootFn: async () => ({ ok: true, real: ws, lexical: ws, workspaceReal: ws }),
        ensureHomeRealFn: async () => ({ real: fakeHome, timedOut: false }),
      });
      assert.equal(res.ok, false, `公网受限态须拦截: ${p}`);
      assert.equal(res.status, 403, `状态码须为 403 而非 400: ${p}`);
      assert.equal(res.isLocalOnly, true, `必须命中 403 LOCAL_ONLY: ${p}`);
    }

    assert.equal(isLiteralHomeTildeSensitivePath('~\\\\.ssh\\id.png', { home: 'C:\\Users\\tester', platform: 'win32' }), true);
    assert.equal(isLiteralHomeTildeSensitivePath('~//.gnupg/sec.png', { home: 'C:\\Users\\tester', platform: 'win32' }), true);
    assert.equal(isLiteralHomeTildeSensitivePath('~//pictures/ok.png', { home: fakeHome, platform: 'darwin' }), false);
  });

  await test('安全审计[重要-5]: touchesWithinRootViaAncestors 超时 Fail-Closed 短路 504 绝不跌入通道 ④/⑤', async () => {
    const fakeHome = path.join(tmpBaseReal, 'home-touch-timeout');
    const ws = path.join(tmpBaseReal, 'ws-touch-timeout');
    const tmpTargetDir = path.join(tmpBaseReal, 'tmp-touch-timeout');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(tmpTargetDir, { recursive: true });
    const targetPng = path.join(tmpTargetDir, 'leak.png');
    fs.writeFileSync(targetPng, VALID_PNG);

    resetSessionMediaRegistryForTests();
    await registerSessionMediaPath(SID_A, targetPng, { cwd: ws, home: fakeHome });

    // 构造慢 lstatFn：前 1 次（touchesWithinRootViaAncestors 首段探测）超时挂起，后续通道立即正常返回
    let lstatCalls = 0;
    const flakeyLstat = async (p) => {
      lstatCalls += 1;
      if (lstatCalls === 1) {
        await new Promise((r) => setTimeout(r, 120));
      }
      return fs.promises.lstat(p);
    };

    const res = await resolveInlineMediaRequest(targetPng, {
      hasWithin: true,
      rawWithin: ws,
      rawSessionId: SID_A,
      isLocal: true,
      home: fakeHome,
      uploadDir: '',
      timeoutMs: 30,
      lstatFn: flakeyLstat,
      tmpdirFn: () => tmpTargetDir,
      activeWorkspacesFn: () => [ws],
      savePathsFn: async () => [],
      checkRegisteredWorkspaceRootFn: async () => ({ ok: true, real: ws, lexical: ws, workspaceReal: ws }),
      ensureHomeRealFn: async () => ({ real: fakeHome, timedOut: false }),
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 504);
    assert.equal(res.code, 'MEDIA_TIMEOUT');
  });

  await test('安全审计[建议-1]: 共享临时根 $HOME 下 ENOTDIR 归 403 且通道 ⑤ 未授权 ENOTDIR 归 403 零状态码差分', async () => {
    const sharedRoot = path.join(tmpBaseReal, 'shared-enotdir');
    const fakeHome = path.join(sharedRoot, 'home-enotdir');
    const ws = path.join(tmpBaseReal, 'ws-enotdir');
    const extDir = path.join(tmpBaseReal, 'ext-enotdir');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });

    const homePlainFile = path.join(fakeHome, 'exist.txt');
    const extPlainFile = path.join(extDir, 'exist.txt');
    fs.writeFileSync(homePlainFile, 'secret');
    fs.writeFileSync(extPlainFile, 'external');

    const common = {
      hasWithin: true,
      rawWithin: ws,
      rawSessionId: SID_A,
      isLocal: true,
      home: fakeHome,
      uploadDir: '',
      tmpdirFn: () => sharedRoot,
      activeWorkspacesFn: () => [ws],
      savePathsFn: async () => [],
      checkRegisteredWorkspaceRootFn: async () => ({ ok: true, real: ws, lexical: ws, workspaceReal: ws }),
      ensureHomeRealFn: async () => ({ real: fakeHome, timedOut: false }),
    };

    // 1) 共享临时根内位于 $HOME 的普通文件继续拼接子路径 -> 命中 resolvedReal 在 $HOME 内，跳过共享临时根最终返 403（绝非 400）
    const rHomeNotDir = await resolveInlineMediaRequest(path.join(homePlainFile, 'sub.png'), common);
    assert.equal(rHomeNotDir.ok, false);
    assert.equal(rHomeNotDir.status, 403);
    assert.equal(rHomeNotDir.code, 'MEDIA_FORBIDDEN');

    // 2) 宿主机外部未授权普通文件继续拼接子路径 -> 通道 ⑤ invalid 落回最终 403 MEDIA_FORBIDDEN（与不存在路径无 400/403 差分）
    const rExtNotDir = await resolveInlineMediaRequest(path.join(extPlainFile, 'sub.png'), common);
    assert.equal(rExtNotDir.ok, false);
    assert.equal(rExtNotDir.status, 403);
    assert.equal(rExtNotDir.code, 'MEDIA_FORBIDDEN');

    const rExtMissing = await resolveInlineMediaRequest(path.join(extDir, 'nonexist.txt', 'sub.png'), common);
    assert.equal(rExtMissing.ok, false);
    assert.equal(rExtMissing.status, 403);
    assert.equal(rExtMissing.code, 'MEDIA_FORBIDDEN');
  });

  await test('安全审计[重要-2]: acquireInlineMediaBlob 加载 SVG 不滞留 blobRefPool、失效后刷新且受 200 LRU 约束', async () => {
    clearInlineMediaCaches();
    syncInlineMediaAuthScope('scope-svg-audit');
    let version = 1;
    const fetchCounts = new Map();
    const mockFetch = async (u) => {
      fetchCounts.set(u, (fetchCounts.get(u) || 0) + 1);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'image/svg+xml' }),
        text: async () => `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><title>v${version}</title></svg>`,
      };
    };

    const mockSanitizeSvg = (raw) => `data:image/svg+xml;base64,${Buffer.from(raw, 'utf8').toString('base64')}`;

    try {
      const svgUrl = '/api/files/inline-media?path=%2Ftmp%2Fchart-audit.svg';
      const svgOpts = { isSvg: true, fetchFn: mockFetch, sanitizeSvg: mockSanitizeSvg, authScopeKey: 'scope-svg-audit' };
      // 1) 并发两次加载同一 SVG：仅利用 blobRefPool 做单飞去重，fetchCount === 1
      const [r1, r2] = await Promise.all([
        acquireInlineMediaBlob(svgUrl, svgOpts),
        acquireInlineMediaBlob(svgUrl, svgOpts),
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r1.isSvg, true);
      assert.equal(r1.isObjectUrl, false);
      assert.equal(r1.src, r2.src);
      assert.equal(fetchCounts.get(svgUrl), 1);

      // 2) 命中 svgDataUrlCache 不重复 fetch
      const rCached = await acquireInlineMediaBlob(svgUrl, svgOpts);
      assert.equal(rCached.src, r1.src);
      assert.equal(fetchCounts.get(svgUrl), 1);

      // 3) invalidateInlineMediaCache 后必须重新 fetch 拿到 v2（证明未滞留在 blobRefPool 绕过失效钩子）
      version = 2;
      invalidateInlineMediaCache(svgUrl);
      const rRefreshed = await acquireInlineMediaBlob(svgUrl, svgOpts);
      assert.equal(rRefreshed.ok, true);
      assert.equal(fetchCounts.get(svgUrl), 2);
      assert.notEqual(rRefreshed.src, r1.src);

      // 4) 连续加载 205 个不同 SVG（超 200 LRU 上界）后，首个 SVG 必被淘汰并触发重新 fetch（证明无界 blobRefPool 未滞留）
      const firstUrl = '/api/files/inline-media?path=%2Ftmp%2Fsvg-lru-0.svg';
      for (let i = 0; i < 205; i += 1) {
        const u = `/api/files/inline-media?path=%2Ftmp%2Fsvg-lru-${i}.svg`;
        const res = await acquireInlineMediaBlob(u, svgOpts);
        assert.equal(res.ok, true);
      }
      assert.equal(fetchCounts.get(firstUrl), 1);
      await acquireInlineMediaBlob(firstUrl, svgOpts);
      assert.equal(fetchCounts.get(firstUrl), 2, '超 200 LRU 后首个 SVG 不应滞留在 blobRefPool');
    } finally {
      clearInlineMediaCaches();
    }
  });

  await test('安全审计[建议-2]: registerSessionMediaPath 拦截 Windows 无盘符根相对路径 + fileWatermarks 128 项 LRU 上界', async () => {
    resetSessionMediaRegistryForTests();
    const winCwd = 'C:\\work\\proj';
    const winHome = 'C:\\Users\\tester';
    const okStat = { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false };
    const noopRp = async (p) => ({ real: p, timedOut: false });
    const noopLstat = async () => okStat;

    // 1) Windows 无盘符根相对路径 `\foo.png` 与 `/foo.png` 绝不能跳出 cwd 落至 C:\foo.png
    const rWinBs = await registerSessionMediaPath(SID_A, '\\foo.png', {
      cwd: winCwd,
      platform: 'win32',
      home: winHome,
      realpathOutcomeFn: noopRp,
      lstatFn: noopLstat,
    });
    const rWinSl = await registerSessionMediaPath(SID_A, '/foo.png', {
      cwd: winCwd,
      platform: 'win32',
      home: winHome,
      realpathOutcomeFn: noopRp,
      lstatFn: noopLstat,
    });
    assert.equal(rWinBs, false, 'win32 下 \\foo.png 必须被拦截');
    assert.equal(rWinSl, false, 'win32 下 /foo.png 必须被拦截');

    // 合法相对路径仍正常入表
    const rWinRel = await registerSessionMediaPath(SID_A, 'charts\\ok.png', {
      cwd: winCwd,
      platform: 'win32',
      home: winHome,
      realpathOutcomeFn: noopRp,
      lstatFn: noopLstat,
    });
    assert.equal(rWinRel, true);
    assert.equal(hasSessionMediaExpectedReal(SID_A, normalizeRealPathForMatch('C:\\work\\proj\\charts\\ok.png', 'win32')), true);

    // 2) fileWatermarks 128 项 LRU 上界验证：写入 135 项水印后，最旧项已被淘汰而最新项仍在缓存
    resetSessionMediaRegistryForTests();
    const wmDir = path.join(tmpBaseReal, 'wm-lru');
    const wmProjDir = path.join(wmDir, 'projects', 'p-wm');
    fs.mkdirSync(wmProjDir, { recursive: true });
    const oldOutPng = path.join(wmDir, 'old-rescan.png');
    const newOutPng = path.join(wmDir, 'new-cached.png');
    fs.writeFileSync(oldOutPng, VALID_PNG);
    fs.writeFileSync(newOutPng, VALID_PNG);

    const oldJsonl = path.join(wmProjDir, `${SID_A}.jsonl`);
    const lineOld = JSON.stringify({
      type: 'assistant',
      cwd: wmDir,
      message: { content: [{ type: 'tool_use', id: 'tu-old', name: 'SendUserFile', input: { file_path: oldOutPng } }] },
    });
    const lineOldRes = JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-old', is_error: false, content: 'ok' }] },
    });
    fs.writeFileSync(oldJsonl, `${lineOld}\n${lineOldRes}\n`, 'utf8');
    const oldSt = fs.statSync(oldJsonl);

    // 先以相同 mtimeMs/size 将 oldJsonl 写入水印（不带交付），再写入 134 份其他文件把 oldJsonl 挤出 128 项 LRU
    hydrateSessionMediaFromRecords(SID_A, [], { filePath: oldJsonl, fileStat: oldSt, isSubagent: true });
    for (let i = 1; i <= 134; i += 1) {
      hydrateSessionMediaFromRecords(SID_A, [], {
        filePath: path.join(wmProjDir, `sub-${i}.jsonl`),
        fileStat: { mtimeMs: 1000 + i, size: 64 },
        isSubagent: true,
      });
    }
    // 此时 oldJsonl 水印已被淘汰，ensureSessionMediaHydrated 即使见到相同 mtimeMs/size 也会重新扫描并登记 oldOutPng
    await ensureSessionMediaHydrated(SID_A, {
      findSessionFileFn: async () => oldJsonl,
      home: path.join(tmpBaseReal, 'home-wm'),
    });
    assert.equal(
      hasSessionMediaExpectedReal(SID_A, normalizeRealPathForMatch(oldOutPng)),
      true,
      '超出 128 LRU 被淘汰的最旧 fileWatermark 应触发重新扫描',
    );

    // 对仍在 128 LRU 内的最新文件写入空记录水印（完全相同 mtimeMs/size），验证命中水印直接跳过不重扫
    const sidRecent = '33333333-3333-4333-8333-333333333333';
    const recentJsonl = path.join(wmProjDir, `${sidRecent}.jsonl`);
    const lineNew = JSON.stringify({
      type: 'assistant',
      cwd: wmDir,
      message: { content: [{ type: 'tool_use', id: 'tu-new', name: 'SendUserFile', input: { file_path: newOutPng } }] },
    });
    const lineNewRes = JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-new', is_error: false, content: 'ok' }] },
    });
    fs.writeFileSync(recentJsonl, `${lineNew}\n${lineNewRes}\n`, 'utf8');
    const recentSt = fs.statSync(recentJsonl);
    hydrateSessionMediaFromRecords(sidRecent, [], { filePath: recentJsonl, fileStat: recentSt, isSubagent: true });
    await ensureSessionMediaHydrated(sidRecent, {
      findSessionFileFn: async () => recentJsonl,
      home: path.join(tmpBaseReal, 'home-wm'),
    });
    assert.equal(
      hasSessionMediaExpectedReal(sidRecent, normalizeRealPathForMatch(newOutPng)),
      false,
      '仍在 128 LRU 内的水印命中同 mtimeMs/size 时应跳过重复扫描',
    );
  });

  await test('安全审计[重要-1/重要-3/建议-3]: fallbackImage 拦 415/LOCAL_ONLY、音视频受限态脱敏、灯箱交接确认 isObjectUrl', () => {
    const src = fs.readFileSync(path.resolve('client/src/components/ChatInlineMedia.jsx'), 'utf8');

    // [重要-1] WorkGroupMediaStrip readyItems + ChatInlineMediaGallery deliveryVerdict + resolvedItems 共 3 处均须拦截 415/MEDIA_CONTENT_MISMATCH/LOCAL_ONLY
    const guardMatches = src.match(/probe\.httpStatus === 415 \|\| probe\.code === 'MEDIA_CONTENT_MISMATCH' \|\| probe\.code === 'LOCAL_ONLY'/g) || [];
    assert.equal(guardMatches.length, 3, `fallbackImage 拦截 415/LOCAL_ONLY 必须覆盖 3 处（实测 ${guardMatches.length} 处）`);

    // [重要-3] InlineMediaVideo & InlineMediaAudio 接收 isRestricted，title 脱敏且受限态隐藏打开本地文件按钮，两处调用方均透传
    assert.match(src, /function InlineMediaVideo\(\{[^}]*isRestricted = false[^}]*\}\)/);
    assert.match(src, /function InlineMediaAudio\(\{[^}]*isRestricted = false[^}]*\}\)/);
    const titleMatches = src.match(/title=\{isRestricted \? fileName : \(path \|\| fileName\)\}/g) || [];
    assert.equal(titleMatches.length, 2, 'Video 与 Audio 标题均须在受限态脱敏为 fileName');
    const openBtnMatches = src.match(/\{path && !isRestricted && \(/g) || [];
    assert.equal(openBtnMatches.length, 2, 'Video 与 Audio 在右侧文件面板打开按钮均须在受限态隐藏');
    assert.match(src, /<InlineMediaVideo[\s\S]{0,220}isRestricted=\{Boolean\(ctx\.isRestricted\)\}/);
    assert.match(src, /<InlineMediaAudio[\s\S]{0,220}isRestricted=\{Boolean\(ctx\.isRestricted\)\}/);
    assert.match(src, /<InlineMediaVideo[\s\S]{0,260}isRestricted=\{isRestricted\}/);
    assert.match(src, /<InlineMediaAudio[\s\S]{0,260}isRestricted=\{isRestricted\}/);

    // [建议-3] transferActiveLightboxToTurns 确认 res?.ok && res.isObjectUrl 后再标记 acquiredStreamUrl，已释放时当场配对 release
    assert.match(
      src,
      /acquireInlineMediaBlob\(streamUrl,\s*\{[\s\S]{0,120}\}\)\.then\(\(res\) => \{[\s\S]{0,180}if \(!res\?\.ok \|\| !res\.isObjectUrl\) return;[\s\S]{0,160}if \(tx\.released\) \{[\s\S]{0,120}releaseInlineMediaBlob\(streamUrl/,
      'transferActiveLightboxToTurns 须确认 res?.ok && res.isObjectUrl 并处理提前 released 配对释放',
    );
  });

  console.log(`\n全部通过 (${passed}/${passed})`);
} finally {
  fs.rmSync(tmpBase, { recursive: true, force: true });
}
