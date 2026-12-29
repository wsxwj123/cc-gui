// r343 后端白盒单元测试：策略纯函数 + 注入路径裁决 + 隔离临时 HOME 真实 HTTP 实例端到端校验。
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, chmodSync } from 'node:fs';

import {
  SVG_MAX_BYTES,
  getInlineMediaSpec,
  hasDisallowedAdsOrColon,
  hasEncodedPathSeparator,
  hasReservedWindowsDeviceName,
  hasUnsafeDoubleSlashOrDevicePrefix,
  inlineMediaSecurityHeaders,
  inspectInlineMediaHeader,
  isHomeOrAncestorRoot,
  isInsideDirStrict,
  isProtectedInlineMediaPath,
  isProtectedRuntimeLexical,
  isSafeRegisteredRoot,
} from '../../server/utils/inline-media-policy.js';
import {
  checkRegisteredWorkspaceRoot,
  projectDirNameOf,
  UPLOAD_DIR,
} from '../../server/utils/safe-path.js';
import { resolveInlineMediaRequest } from '../../server/routes/files.js';
import { readRegisteredImageSavePaths } from '../../server/routes/image.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

// 构造各类最小合法媒体二进制载荷
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const VALID_WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x20, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(16)]);
const VALID_GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;');
const VALID_BMP = (() => {
  const b = Buffer.alloc(54);
  b.write('BM', 0, 'latin1');
  b.writeUInt32LE(54, 2);
  b.writeUInt32LE(40, 14);
  return b;
})();
const VALID_AVIF = (() => {
  const b = Buffer.alloc(24);
  b.writeUInt32BE(24, 0);
  b.write('ftypavif', 4, 'latin1');
  b.writeUInt32BE(0, 12);
  b.write('mif1avif', 16, 'latin1');
  return b;
})();
const VALID_SVG = Buffer.from('<?xml version="1.0" encoding="utf-8"?><!-- ok --><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>');
const VALID_MP4 = (() => {
  const b = Buffer.alloc(64);
  b.writeUInt32BE(24, 0);
  b.write('ftypisom', 4, 'latin1');
  b.writeUInt32BE(40, 24);
  b.write('mdat', 28, 'latin1');
  return b;
})();
const VALID_WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
const VALID_OGG = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(16)]);
const VALID_WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVE'), Buffer.alloc(16)]);
const VALID_FLAC = Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(16)]);
const VALID_MP3_ID3 = (() => {
  const b = Buffer.alloc(32);
  b.write('ID3', 0, 'latin1');
  b[3] = 3; // ID3v2.3
  b[4] = 0;
  b[9] = 10; // tagSize = 10, 10 + 10 = 20 < 32
  b[20] = 0xff;
  b[21] = 0xfb;
  b[22] = 0x90;
  return b;
})();
const VALID_MP3_SYNC = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00]);
const VALID_AAC_ADTS = (() => {
  const b = Buffer.alloc(16);
  b[0] = 0xff;
  b[1] = 0xf1;
  b[2] = 0x50; // sampleRateIdx = 4
  // frameLen = 16 -> bits in b[3..5]
  b[3] = 0x80;
  b[4] = (16 >> 3) & 0xff;
  b[5] = ((16 & 0x07) << 5) | 0x1f;
  return b;
})();

async function findFreePort(start = 6720, end = 6980) {
  for (let port = start; port <= end; port += 1) {
    // eslint-disable-next-line no-await-in-loop
    const ok = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.once('listening', () => srv.close(() => resolve(true)));
      srv.listen(port, '127.0.0.1');
    });
    if (ok) return port;
  }
  throw new Error('no free port in 6720..6980');
}

function httpRequest({ port, method = 'GET', reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitForServerHealth(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await httpRequest({ port, reqPath: '/api/health' });
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('server health timeout');
}

console.log('r343 后端白盒单元测试');

// ── 1. 策略纯函数单测 ──────────────────────────────────────────────────────────
await test('19 类媒体白名单、MIME 与安全响应头（含 SVG 强 CSP）', async () => {
  const exts = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'svg', 'mp4', 'webm', 'mov', 'm4v', 'ogv', 'mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac'];
  for (const ext of exts) {
    const spec = getInlineMediaSpec(`/ws/file.${ext.toUpperCase()}`);
    assert.ok(spec, `missing spec for ${ext}`);
    const hdrs = inlineMediaSecurityHeaders(spec);
    assert.equal(hdrs['X-Content-Type-Options'], 'nosniff');
    assert.equal(hdrs['Cross-Origin-Resource-Policy'], 'same-origin');
    assert.ok(hdrs['Cache-Control'].includes('no-store'));
    assert.equal(hdrs['X-CGUI-Media-Kind'], spec.kind);
    if (ext === 'svg') {
      assert.ok(hdrs['Content-Security-Policy'].includes('sandbox'));
      assert.ok(hdrs['Content-Security-Policy'].includes("base-uri 'none'"));
      assert.ok(hdrs['Content-Security-Policy'].includes("form-action 'none'"));
      assert.ok(hdrs['Content-Security-Policy'].includes("default-src 'none'"));
    } else {
      assert.equal(hdrs['Content-Security-Policy'], 'sandbox');
    }
  }
  assert.equal(getInlineMediaSpec('/ws/index.html'), null);
  assert.equal(getInlineMediaSpec('/ws/.env'), null);
  assert.equal(getInlineMediaSpec('/ws/.png'), null, '裸隐藏文件 .png 必须拒收');
  assert.equal(getInlineMediaSpec('C:\\ws\\.mp4'), null, 'Windows 裸隐藏文件 .mp4 必须拒收');
  assert.ok(getInlineMediaSpec('/ws/..foo.png'), '..foo.png 仍应正常识别为 png');
});

await test('全量严格魔数/容器头防伪装校验（含空 ID3、UTF-16 BOM、<!--free-->、SVG 内部子集 [）', async () => {
  assert.equal(inspectInlineMediaHeader('png', VALID_PNG, VALID_PNG.length), true);
  assert.equal(inspectInlineMediaHeader('jpg', VALID_JPEG, VALID_JPEG.length), true);
  assert.equal(inspectInlineMediaHeader('webp', VALID_WEBP, VALID_WEBP.length), true);
  assert.equal(inspectInlineMediaHeader('gif', VALID_GIF, VALID_GIF.length), true);
  assert.equal(inspectInlineMediaHeader('bmp', VALID_BMP, VALID_BMP.length), true);
  assert.equal(inspectInlineMediaHeader('avif', VALID_AVIF, VALID_AVIF.length), true);
  assert.equal(inspectInlineMediaHeader('svg', VALID_SVG, VALID_SVG.length), true);
  assert.equal(inspectInlineMediaHeader('mp4', VALID_MP4, VALID_MP4.length), true);
  assert.equal(inspectInlineMediaHeader('mov', VALID_MP4, VALID_MP4.length), true);
  assert.equal(inspectInlineMediaHeader('m4a', VALID_MP4, VALID_MP4.length), true);
  assert.equal(inspectInlineMediaHeader('webm', VALID_WEBM, VALID_WEBM.length), true);
  assert.equal(inspectInlineMediaHeader('ogv', VALID_OGG, VALID_OGG.length), true);
  assert.equal(inspectInlineMediaHeader('ogg', VALID_OGG, VALID_OGG.length), true);
  assert.equal(inspectInlineMediaHeader('wav', VALID_WAV, VALID_WAV.length), true);
  assert.equal(inspectInlineMediaHeader('flac', VALID_FLAC, VALID_FLAC.length), true);
  assert.equal(inspectInlineMediaHeader('mp3', VALID_MP3_ID3, VALID_MP3_ID3.length), true);
  assert.equal(inspectInlineMediaHeader('mp3', VALID_MP3_SYNC, VALID_MP3_SYNC.length), true);
  assert.equal(inspectInlineMediaHeader('aac', VALID_AAC_ADTS, VALID_AAC_ADTS.length), true);

  // 伪装与非法载荷必须全部拒绝
  const htmlBuf = Buffer.from('<html><script>alert(1)</script></html>');
  assert.equal(inspectInlineMediaHeader('png', htmlBuf, htmlBuf.length), false);
  assert.equal(inspectInlineMediaHeader('svg', htmlBuf, htmlBuf.length), false);
  const freeComment = Buffer.from('<!--free--><html><script>1</script></html>');
  assert.equal(inspectInlineMediaHeader('mp4', freeComment, freeComment.length), false);
  const utf16Bom = Buffer.from([0xff, 0xfe, 0x3c, 0x00, 0x68, 0x00]);
  assert.equal(inspectInlineMediaHeader('mp3', utf16Bom, utf16Bom.length), false);
  assert.equal(inspectInlineMediaHeader('aac', utf16Bom, utf16Bom.length), false);
  // 10 字节空 ID3 头（无音频载荷 10 + 0 === totalSize）必须拒
  const emptyId3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  assert.equal(inspectInlineMediaHeader('mp3', emptyId3, emptyId3.length), false);
  // BMP 保留字节非 0 或非法 DIB 头
  const badBmp = Buffer.from(VALID_BMP);
  badBmp[6] = 1;
  assert.equal(inspectInlineMediaHeader('bmp', badBmp, badBmp.length), false);
  // AVIF 非 4B 对齐 brand 伪装
  const badAvif = Buffer.alloc(24);
  badAvif.writeUInt32BE(24, 0);
  badAvif.write('ftypisom', 4, 'latin1');
  badAvif.write('xxavifxx', 16, 'latin1'); // 偏移 18，非 4B 对齐
  assert.equal(inspectInlineMediaHeader('avif', badAvif, badAvif.length), false);
  // SVG 含内部子集 [ 或 <!ENTITY 或超 2MiB
  const svgInternalSubset = Buffer.from('<!DOCTYPE svg [<!ELEMENT svg ANY>]><svg/>');
  assert.equal(inspectInlineMediaHeader('svg', svgInternalSubset, svgInternalSubset.length), false);
  const svgEntity = Buffer.from('<!DOCTYPE svg [<!ENTITY x "y">]><svg>&x;</svg>');
  assert.equal(inspectInlineMediaHeader('svg', svgEntity, svgEntity.length), false);
  assert.equal(inspectInlineMediaHeader('svg', VALID_SVG, SVG_MAX_BYTES + 1), false);
  assert.equal(inspectInlineMediaHeader('png', Buffer.alloc(0), 0), false);
});

await test('精确段界（保护 ..foo.png）、5 步保留名、双斜杠/设备前缀、编码分隔符与跨平台 ADS', async () => {
  assert.equal(isInsideDirStrict(path.posix, '/ws/..foo.png', '/ws'), true);
  assert.equal(isInsideDirStrict(path.posix, '/ws/../etc/a.png', '/ws'), false);
  assert.equal(hasReservedWindowsDeviceName('/ws/..foo.png'), false);
  assert.equal(hasReservedWindowsDeviceName('/ws/console.png'), false);
  assert.equal(hasReservedWindowsDeviceName('C:\\ws\\CON\\a.png'), true);
  assert.equal(hasReservedWindowsDeviceName('/ws/nul .mp4'), true);
  assert.equal(hasReservedWindowsDeviceName('/ws/PRN   .wav'), true);
  assert.equal(hasReservedWindowsDeviceName('/ws/COM\u00b9.png'), true);
  assert.equal(hasReservedWindowsDeviceName('/ws/LPT\u00b3.mp4'), true);

  assert.equal(hasUnsafeDoubleSlashOrDevicePrefix('/\\evil\\a.png'), true);
  assert.equal(hasUnsafeDoubleSlashOrDevicePrefix('//?/C:/a.png'), true);
  assert.equal(hasUnsafeDoubleSlashOrDevicePrefix('/Device/a.png'), true);
  assert.equal(hasEncodedPathSeparator('/ws/dir/a%2fb.png'), true);
  assert.equal(hasEncodedPathSeparator('/ws/dir/a%5cb.png'), true);

  assert.equal(hasDisallowedAdsOrColon('/ws/shot 12:30.png', 'darwin'), false);
  assert.equal(hasDisallowedAdsOrColon('/ws/a.png::$DATA', 'darwin'), true);
  assert.equal(hasDisallowedAdsOrColon('C:\\ws\\a.png:hidden', 'win32'), true);
  assert.equal(hasDisallowedAdsOrColon('C:\\ws\\a.png', 'win32'), false);

  assert.equal(isProtectedInlineMediaPath('/Users/alice/.ssh/id.png', { home: '/Users/alice', platform: 'darwin' }), true);
  assert.equal(isProtectedInlineMediaPath('/Users/alice/ws/.claude/diagrams/arch.png', { home: '/Users/alice', platform: 'darwin' }), false);
  assert.equal(isProtectedRuntimeLexical('/Users/alice/.claude-gui/cu-runtime/a.png', { home: '/Users/alice', platform: 'darwin' }), true);
  assert.equal(isProtectedRuntimeLexical('/Users/alice/.claude-gui/browser-profiles/default/a.png', { home: '/Users/alice', platform: 'darwin' }), true);
  assert.equal(isProtectedRuntimeLexical('/Users/alice/.claude-gui/managed-browser/a.png', { home: '/Users/alice', platform: 'darwin' }), true);
  assert.equal(isProtectedRuntimeLexical('/Users/alice/.claude-gui/cu-runtime-backup/a.png', { home: '/Users/alice', platform: 'darwin' }), false);

  assert.equal(isHomeOrAncestorRoot('/Users', { home: '/Users/alice', platform: 'darwin' }), true);
  assert.equal(isHomeOrAncestorRoot('/home', { home: '/home/alice', platform: 'linux' }), true);
  assert.equal(isHomeOrAncestorRoot('C:\\Users', { home: 'C:\\Users\\alice', platform: 'win32' }), true);
  assert.equal(isHomeOrAncestorRoot('/Users/alice-other', { home: '/Users/alice', platform: 'darwin' }), false);

  assert.equal(isSafeRegisteredRoot('/', { home: '/Users/alice', platform: 'darwin' }), false);
  assert.equal(isSafeRegisteredRoot('/Users/alice', { home: '/Users/alice', platform: 'darwin' }), false);
  assert.equal(isSafeRegisteredRoot('/Users', { home: '/Users/alice', platform: 'darwin' }), false);
  assert.equal(isSafeRegisteredRoot('/home', { home: '/home/alice', platform: 'linux' }), false);
  assert.equal(isSafeRegisteredRoot('C:\\Users', { home: 'C:\\Users\\alice', platform: 'win32' }), false);
  assert.equal(isSafeRegisteredRoot('/Users/alice/.ssh', { home: '/Users/alice', platform: 'darwin' }), false);
  assert.equal(isSafeRegisteredRoot('/Users/alice/AI-Images', { home: '/Users/alice', platform: 'darwin' }), true);
});

await test('checkRegisteredWorkspaceRoot: 拒收 $HOME 真祖先、区分大小写卷 dev:ino 防冒用与慢盘抗阻塞', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'r343-safe-root-'));
  try {
    const projectsDir = path.join(tmpDir, '.claude', 'projects');
    mkdirSync(projectsDir, { recursive: true });

    // 1) $HOME 真祖先目录（/Users、/home、C:\Users）一律返 403 FORBIDDEN
    for (const [cand, home, plat] of [
      ['/Users', '/Users/alice', 'darwin'],
      ['/home', '/home/alice', 'linux'],
      ['C:\\Users', 'C:\\Users\\alice', 'win32'],
    ]) {
      const r = await checkRegisteredWorkspaceRoot(cand, {
        home,
        platform: plat,
        projectsDir,
        activeWorkspaces: [cand],
        realpathOf: async (p) => p,
      });
      assert.equal(r.ok, false, `$HOME 祖先 ${cand} 必须拒收`);
      assert.equal(r.status, 403);
      assert.equal(r.code, 'FORBIDDEN');
    }

    // 2) 区分大小写 APFS / Windows 目录：仅登记 /Volumes/CaseAPFS/Project，以不同 dev:ino 请求 /Volumes/CaseAPFS/project 必须拒 403
    const regPath = '/Volumes/CaseAPFS/Project';
    const spoofPath = '/Volumes/CaseAPFS/project';
    const regKey = projectDirNameOf(regPath, 'darwin');
    const regProjDir = path.join(projectsDir, regKey);
    mkdirSync(regProjDir, { recursive: true });
    writeFileSync(path.join(regProjDir, '.cgui-meta.json'), JSON.stringify({ cwd: regPath, addedAt: Date.now() }));

    const rSpoof = await checkRegisteredWorkspaceRoot(spoofPath, {
      home: '/Users/alice',
      platform: 'darwin',
      projectsDir,
      realpathOf: async (p) => p,
      statOf: async () => ({ isDirectory: () => true }),
      lstatOf: async (p) => {
        if (p === regPath) return { dev: 99n, ino: 1001n, isSymbolicLink: () => false, isDirectory: () => true };
        if (p === spoofPath) return { dev: 99n, ino: 2002n, isSymbolicLink: () => false, isDirectory: () => true };
        return { dev: 1n, ino: 1n, isSymbolicLink: () => false, isDirectory: () => true };
      },
    });
    assert.equal(rSpoof.ok, false, '区分大小写卷不同 dev:ino 不得被大小写折叠短路放行');
    assert.equal(rSpoof.status, 403);
    assert.equal(rSpoof.code, 'FORBIDDEN');

    // 同一 dev:ino（不区分大小写卷指向同目录）正常放行
    const rSameIno = await checkRegisteredWorkspaceRoot(spoofPath, {
      home: '/Users/alice',
      platform: 'darwin',
      projectsDir,
      realpathOf: async (p) => p,
      statOf: async () => ({ isDirectory: () => true }),
      lstatOf: async (p) => {
        if (p === regPath || p === spoofPath) return { dev: 99n, ino: 1001n, isSymbolicLink: () => false, isDirectory: () => true };
        return { dev: 1n, ino: 1n, isSymbolicLink: () => false, isDirectory: () => true };
      },
    });
    assert.equal(rSameIno.ok, true, '相同 dev:ino 同目录应放行');

    // 3) 优先匹配 ~/.claude/projects（无视慢盘 activeWorkspaces），且 activeWorkspaces 首条慢盘超时跳过后可命中后续合法根
    const regSlowCheck = await checkRegisteredWorkspaceRoot(regPath, {
      home: '/Users/alice',
      platform: 'darwin',
      projectsDir,
      activeWorkspaces: ['/Volumes/StuckActive'],
      realpathOf: async (p) => {
        if (p.includes('StuckActive')) throw Object.assign(new Error('should not touch slow active ws'), { code: 'EIO' });
        return p;
      },
      statOf: async () => ({ isDirectory: () => true }),
    });
    assert.equal(regSlowCheck.ok, true, '已登记工作区应先于 activeWorkspaces 命中');

    const activeGood = '/Users/alice/fresh-ws';
    const rActiveSkipSlow = await checkRegisteredWorkspaceRoot(activeGood, {
      home: '/Users/alice',
      platform: 'darwin',
      projectsDir,
      timeoutMs: 800,
      activeWorkspaces: ['/Volumes/StuckActive', activeGood],
      realpathOf: async (p) => {
        if (p.includes('StuckActive')) return new Promise(() => {}); // 永久挂起模拟慢盘
        return p;
      },
      statOf: async () => ({ isDirectory: () => true }),
    });
    assert.equal(rActiveSkipSlow.ok, true, 'activeWorkspaces 单条慢盘超时应跳过并继续命中后续合法根');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test('resolveInlineMediaRequest 惰性短路与慢盘 savePath 跳过/504 判定', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'r343-unit-inject-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    const goodSave = path.join(tmpDir, 'good-save');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(goodSave, { recursive: true });
    const imgInWs = path.join(wsDir, 'a.png');
    const imgInSave = path.join(goodSave, 'b.webp');
    writeFileSync(imgInWs, VALID_PNG);
    writeFileSync(imgInSave, VALID_WEBP);

    let savePathsCalled = 0;
    const wsReal = path.resolve(wsDir);
    // within 内不存在的文件应立即短路 404，绝不调用 savePathsFn
    const rMissing = await resolveInlineMediaRequest(path.join(wsDir, 'missing.png'), {
      hasWithin: true,
      rawWithin: wsDir,
      home: tmpDir,
      uploadDir: '',
      checkRegisteredWorkspaceRootFn: async () => ({ ok: true, real: wsReal, lexical: wsReal, workspaceReal: wsReal }),
      savePathsFn: async () => { savePathsCalled += 1; return ['/Volumes/StuckDrive/imgs']; },
      ensureHomeRealFn: async () => ({ real: tmpDir, timedOut: false }),
    });
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.status, 404);
    assert.equal(rMissing.code, 'MEDIA_NOT_FOUND');
    assert.equal(savePathsCalled, 0, 'within 内 ENOENT 必须短路，不得触碰 savePath');

    // 第一条 savePath 超时跳过，第二条合法 savePath 照常命中 200
    const rSecondSave = await resolveInlineMediaRequest(imgInSave, {
      hasWithin: false,
      home: tmpDir,
      uploadDir: '',
      savePathsFn: async () => ['/Volumes/StuckDrive/imgs', goodSave],
      ensureHomeRealFn: async () => ({ real: tmpDir, timedOut: false }),
      realpathOutcomeFn: async (p) => {
        if (p.includes('StuckDrive')) return { timedOut: true };
        return { real: p };
      },
    });
    assert.equal(rSecondSave.ok, true);
    assert.equal(rSecondSave.spec.ext, 'webp');

    // 全部允许根均未命中且发生超时 → 504 MEDIA_TIMEOUT
    const rTimeout = await resolveInlineMediaRequest(path.join(tmpDir, 'nowhere.png'), {
      hasWithin: false,
      home: tmpDir,
      uploadDir: '',
      savePathsFn: async () => ['/Volumes/StuckDrive/imgs'],
      ensureHomeRealFn: async () => ({ real: tmpDir, timedOut: false }),
      realpathOutcomeFn: async () => ({ timedOut: true }),
    });
    assert.equal(rTimeout.ok, false);
    assert.equal(rTimeout.status, 504);
    assert.equal(rTimeout.code, 'MEDIA_TIMEOUT');

    // 确认 resolveInlineMediaRequest 热路径不包含同步 FS 调用（isCuaRuntimePath / isManagedBrowserProtectedPath）
    const { readFileSync } = await import('node:fs');
    const filesRouteSrc = readFileSync(path.resolve('server/routes/files.js'), 'utf8');
    const fnStart = filesRouteSrc.indexOf('export async function resolveInlineMediaRequest');
    const fnEnd = filesRouteSrc.indexOf('async function handleInlineMedia', fnStart);
    assert.ok(fnStart > 0 && fnEnd > fnStart);
    const fnBody = filesRouteSrc.slice(fnStart, fnEnd);
    assert.ok(!fnBody.includes('isCuaRuntimePath('), 'resolveInlineMediaRequest 热路径不得调用同步 isCuaRuntimePath');
    assert.ok(!fnBody.includes('isManagedBrowserProtectedPath('), 'resolveInlineMediaRequest 热路径不得调用同步 isManagedBrowserProtectedPath');
    assert.ok(!/\b(?:statSync|lstatSync|realpathSync|readlinkSync)\b/.test(fnBody), 'resolveInlineMediaRequest 不得包含同步 FS syscall');

    // 目录嵌套深度 >= 65 层时 checkProtectedRuntimeDevInoAsync 必须 Fail-Closed 返 403 MEDIA_FORBIDDEN，且传 { bigint: true }
    const deepSegs = Array.from({ length: 66 }, (_, i) => `d${i}`);
    const deepRoot = path.join(tmpDir, 'deep-ws');
    const deepFile = path.join(deepRoot, ...deepSegs, 'pic.png');
    const runtimeDir = path.join(tmpDir, '.claude-gui', 'cu-runtime');
    let sawBigintOpt = false;
    const rDeep = await resolveInlineMediaRequest(deepFile, {
      hasWithin: true,
      rawWithin: deepRoot,
      home: tmpDir,
      uploadDir: '',
      checkRegisteredWorkspaceRootFn: async () => ({ ok: true, real: deepRoot, lexical: deepRoot, workspaceReal: deepRoot }),
      ensureHomeRealFn: async () => ({ real: tmpDir, timedOut: false }),
      lstatFn: async (p) => {
        if (p === deepFile) {
          return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true };
        }
        return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false };
      },
      statFn: async (p, opts) => {
        if (opts && opts.bigint === true) sawBigintOpt = true;
        if (p === runtimeDir) {
          return { dev: 77n, ino: 9007199254740995n, isDirectory: () => true };
        }
        return { dev: 1n, ino: 100n, isDirectory: () => true };
      },
    });
    assert.equal(sawBigintOpt, true, 'checkProtectedRuntimeDevInoAsync 必须以 { bigint: true } 调用 statFn');
    assert.equal(rDeep.ok, false, '深度 >= 65 层必须 Fail-Closed 拒绝');
    assert.equal(rDeep.status, 403);
    assert.equal(rDeep.code, 'MEDIA_FORBIDDEN');

    // !isLocal 下：C:\ws\CON.png、C:\ws\a.png:hidden 与相对路径 .ssh/a.png 必须零调用 isRemoteSensitiveFn 且按契约返 403/400
    let remoteSensitiveCalls = 0;
    const countingRemoteSensitive = async () => {
      remoteSensitiveCalls += 1;
      return true;
    };
    const rRemoteCon = await resolveInlineMediaRequest('C:\\ws\\CON.png', {
      isLocal: false,
      platform: 'win32',
      home: 'C:\\Users\\alice',
      uploadDir: '',
      ensureHomeRealFn: async () => ({ real: 'C:\\Users\\alice', timedOut: false }),
      isRemoteSensitiveFn: countingRemoteSensitive,
    });
    assert.equal(rRemoteCon.ok, false);
    assert.equal(rRemoteCon.status, 403);
    assert.equal(rRemoteCon.code, 'MEDIA_FORBIDDEN');

    const rRemoteAds = await resolveInlineMediaRequest('C:\\ws\\a.png:hidden', {
      isLocal: false,
      platform: 'win32',
      home: 'C:\\Users\\alice',
      uploadDir: '',
      ensureHomeRealFn: async () => ({ real: 'C:\\Users\\alice', timedOut: false }),
      isRemoteSensitiveFn: countingRemoteSensitive,
    });
    assert.equal(rRemoteAds.ok, false);
    assert.equal(rRemoteAds.status, 403);
    assert.equal(rRemoteAds.code, 'MEDIA_FORBIDDEN');

    const rRemoteRelSsh = await resolveInlineMediaRequest('.ssh/a.png', {
      isLocal: false,
      platform: 'darwin',
      home: '/Users/alice',
      uploadDir: '',
      ensureHomeRealFn: async () => ({ real: '/Users/alice', timedOut: false }),
      isRemoteSensitiveFn: countingRemoteSensitive,
    });
    assert.equal(rRemoteRelSsh.ok, false);
    assert.equal(rRemoteRelSsh.status, 400);
    assert.equal(rRemoteRelSsh.code, 'MEDIA_INVALID_PATH');
    assert.equal(remoteSensitiveCalls, 0, '非法保留名/ADS/相对路径不得提前触发 isRemoteSensitiveFn 触盘');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ── 2. 隔离临时 HOME 真实后端进程 HTTP 实测 ─────────────────────────────────────
const isoHome = mkdtempSync(path.join(os.tmpdir(), 'r343-srv-home-'));
const port = await findFreePort();
let srvProc = null;
const uploadTestFile = path.join(UPLOAD_DIR, `r343-unit-upload-${process.pid}-${Date.now()}.jpg`);

try {
  // 准备隔离工作区、登记记录、生图保存目录与各类测试夹具
  const wsDir = path.join(isoHome, 'workspace-a');
  const wsClaudeSub = path.join(wsDir, '.claude');
  const privateDir = path.join(isoHome, 'Pictures');
  const saveDir = path.join(isoHome, 'ai-images');
  const sshDir = path.join(isoHome, '.ssh');
  const cguiDir = path.join(isoHome, '.claude-gui');
  const outsideDir = path.join(isoHome, 'outside');
  for (const d of [wsDir, wsClaudeSub, privateDir, saveDir, sshDir, cguiDir, outsideDir, UPLOAD_DIR]) {
    mkdirSync(d, { recursive: true });
  }

  // 在 ~/.claude/projects 中登记 workspace-a
  const projDirName = projectDirNameOf(wsDir);
  const regDir = path.join(isoHome, '.claude', 'projects', projDirName);
  mkdirSync(regDir, { recursive: true });
  writeFileSync(path.join(regDir, '.cgui-meta.json'), JSON.stringify({ cwd: wsDir, addedAt: Date.now() }));

  // 写入生图保存目录配置（含合法目录 + 非法根目录 / $HOME / .ssh）
  writeFileSync(path.join(cguiDir, 'image-providers.json'), JSON.stringify([
    { id: 'bad-root', savePath: '/' },
    { id: 'bad-home', savePath: isoHome },
    { id: 'bad-ssh', savePath: sshDir },
    { id: 'good', savePath: saveDir },
  ]));

  // 写入测试文件
  const wsPng = path.join(wsDir, 'chart.png');
  const wsDotDotPng = path.join(wsDir, '..foo.png');
  const wsColonPng = path.join(wsDir, 'shot 12:30.png');
  const wsClaudePng = path.join(wsClaudeSub, 'arch.png');
  const wsSvg = path.join(wsDir, 'diagram.svg');
  const wsMp4 = path.join(wsDir, 'demo.mp4');
  const wsEnv = path.join(wsDir, 'secret.env');
  const wsHtml = path.join(wsDir, 'evil.html');
  const wsFakePng = path.join(wsDir, 'fake.png');
  const wsFakeMp4 = path.join(wsDir, 'fake.mp4');
  const wsFakeMp3 = path.join(wsDir, 'fake.mp3');
  const wsEmptyId3Mp3 = path.join(wsDir, 'empty-id3.mp3');
  const wsXxeSvg = path.join(wsDir, 'xxe.svg');
  const privatePng = path.join(privateDir, 'private.png');
  const saveWebp = path.join(saveDir, 'gen.webp');
  const sshPng = path.join(sshDir, 'leak.png');
  const outsidePng = path.join(outsideDir, 'ext.png');

  writeFileSync(wsPng, VALID_PNG);
  writeFileSync(wsDotDotPng, VALID_PNG);
  writeFileSync(wsColonPng, VALID_PNG);
  writeFileSync(wsClaudePng, VALID_PNG);
  writeFileSync(wsSvg, VALID_SVG);
  // 写入稍大的合法 MP4 便于测 Range 206
  const largeMp4 = Buffer.concat([VALID_MP4, Buffer.alloc(4096, 0x55)]);
  writeFileSync(wsMp4, largeMp4);
  writeFileSync(wsEnv, 'SECRET=1\n');
  writeFileSync(wsHtml, '<html><script>alert(1)</script></html>');
  writeFileSync(wsFakePng, '<html><script>alert(1)</script></html>');
  writeFileSync(wsFakeMp4, '<!--free--><html><script>1</script></html>');
  writeFileSync(wsFakeMp3, Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00]));
  writeFileSync(wsEmptyId3Mp3, Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
  writeFileSync(wsXxeSvg, '<!DOCTYPE svg [<!ENTITY x "y">]><svg/>');
  writeFileSync(privatePng, VALID_PNG);
  writeFileSync(saveWebp, VALID_WEBP);
  writeFileSync(sshPng, VALID_PNG);
  writeFileSync(outsidePng, VALID_PNG);
  writeFileSync(uploadTestFile, VALID_JPEG);

  // 软链夹具
  const symToEnv = path.join(wsDir, 'link-env.png');
  const symToMissingEnv = path.join(wsDir, 'link-missing-env.png');
  const symToOutside = path.join(wsDir, 'link-outside.png');
  const symOutsideDir = path.join(wsDir, 'ext-dir');
  const symBackToWs = path.join(outsideDir, 'back.png');
  const symWithinSsh = path.join(isoHome, 'link-ssh-dir');
  symlinkSync(wsEnv, symToEnv);
  symlinkSync(path.join(wsDir, 'missing.env'), symToMissingEnv);
  symlinkSync(outsidePng, symToOutside);
  symlinkSync(outsideDir, symOutsideDir);
  symlinkSync(wsPng, symBackToWs);
  symlinkSync(sshDir, symWithinSsh);

  // 启动隔离后端实例
  srvProc = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: isoHome,
      PORT: String(port),
      CGUI_HOST: '127.0.0.1',
      CGUI_DISABLE_UPDATE_CHECK: '1',
      CGUI_DISABLE_MEDIA_KEY: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForServerHealth(port);

  const q = (p, w) => `/api/files/inline-media?path=${encodeURIComponent(p)}${w !== undefined ? `&within=${encodeURIComponent(w)}` : ''}`;

  await test('HTTP 200: 已登记 within、..foo.png、12:30.png、工作区内 .claude/、savePath 与 UPLOAD_DIR', async () => {
    for (const [p, w, mime, kind] of [
      [wsPng, wsDir, 'image/png', 'image'],
      [wsDotDotPng, wsDir, 'image/png', 'image'],
      [wsColonPng, wsDir, 'image/png', 'image'],
      [wsClaudePng, wsDir, 'image/png', 'image'],
      [saveWebp, undefined, 'image/webp', 'image'],
      [uploadTestFile, undefined, 'image/jpeg', 'image'],
    ]) {
      const r = await httpRequest({ port, reqPath: q(p, w) });
      assert.equal(r.status, 200, `expected 200 for ${p}, got ${r.status} ${r.body.toString()}`);
      assert.equal(r.headers['content-type'], mime);
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['cross-origin-resource-policy'], 'same-origin');
      assert.equal(r.headers['x-cgui-media-kind'], kind);
      assert.ok(String(r.headers['cache-control']).includes('no-store'));
    }

    const svgRes = await httpRequest({ port, reqPath: q(wsSvg, wsDir) });
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers['content-type'], 'image/svg+xml; charset=utf-8');
    assert.ok(String(svgRes.headers['content-security-policy']).includes("base-uri 'none'"));
    assert.ok(String(svgRes.headers['content-security-policy']).includes("form-action 'none'"));
  });

  await test('HTTP 403/400/404: 伪造 within、未登记目录、异常 savePath、软链逃逸与悬空非媒体一致 403', async () => {
    // 私有家目录图片拒绝 403
    const rPriv = await httpRequest({ port, reqPath: q(privatePng, wsDir) });
    assert.equal(rPriv.status, 403);
    assert.equal(rPriv.headers['x-cgui-error-code'], 'MEDIA_FORBIDDEN');

    // 伪造 within（/etc、$HOME、未登记 Pictures、不存在未登记目录、软链指向 .ssh）全返 403
    for (const badWithin of ['/etc', isoHome, privateDir, path.join(isoHome, 'no-such-unregistered'), symWithinSsh]) {
      const r = await httpRequest({ port, reqPath: q(privatePng, badWithin) });
      assert.equal(r.status, 403, `bad within ${badWithin} expected 403, got ${r.status}`);
      assert.equal(r.headers['x-cgui-error-code'], 'MEDIA_FORBIDDEN');
    }

    // 异常 savePath（/、$HOME、.ssh）自动忽略 → .ssh 内图片返 403
    const rSsh = await httpRequest({ port, reqPath: q(sshPng) });
    assert.equal(rSsh.status, 403);
    assert.equal(rSsh.headers['x-cgui-error-code'], 'MEDIA_FORBIDDEN');

    // 软链逃逸与经外部目录折回均返 403 MEDIA_FORBIDDEN
    const rEsc = await httpRequest({ port, reqPath: q(symToOutside, wsDir) });
    assert.equal(rEsc.status, 403);
    assert.equal(rEsc.headers['x-cgui-error-code'], 'MEDIA_FORBIDDEN');
    const rBack = await httpRequest({ port, reqPath: q(path.join(symOutsideDir, 'back.png'), wsDir) });
    assert.equal(rBack.status, 403);
    assert.equal(rBack.headers['x-cgui-error-code'], 'MEDIA_FORBIDDEN');

    // a.png -> secret.env 与悬空 b.png -> missing.env 统一返 403 MEDIA_UNSUPPORTED_TYPE
    const rSymEnv = await httpRequest({ port, reqPath: q(symToEnv, wsDir) });
    assert.equal(rSymEnv.status, 403);
    assert.equal(rSymEnv.headers['x-cgui-error-code'], 'MEDIA_UNSUPPORTED_TYPE');
    const rSymMiss = await httpRequest({ port, reqPath: q(symToMissingEnv, wsDir) });
    assert.equal(rSymMiss.status, 403);
    assert.equal(rSymMiss.headers['x-cgui-error-code'], 'MEDIA_UNSUPPORTED_TYPE');

    // 工作区内合法不存在媒体返 404 MEDIA_NOT_FOUND
    const r404 = await httpRequest({ port, reqPath: q(path.join(wsDir, 'absent.png'), wsDir) });
    assert.equal(r404.status, 404);
    assert.equal(r404.headers['x-cgui-error-code'], 'MEDIA_NOT_FOUND');

    // 编码分隔符、保留名、双斜杠返 403；尾斜杠返 400
    const rEnc = await httpRequest({ port, reqPath: `/api/files/inline-media?path=${encodeURIComponent(`${wsDir}/a%2fb.png`)}&within=${encodeURIComponent(wsDir)}` });
    assert.equal(rEnc.status, 403);
    const rRes = await httpRequest({ port, reqPath: q(path.join(wsDir, 'nul .mp4'), wsDir) });
    assert.equal(rRes.status, 403);
    const rDbl = await httpRequest({ port, reqPath: q('/\\evil\\a.png', wsDir) });
    assert.equal(rDbl.status, 403);
    const rSlash = await httpRequest({ port, reqPath: q(`${wsPng}/`, wsDir) });
    assert.equal(rSlash.status, 400);
    assert.equal(rSlash.headers['x-cgui-error-code'], 'MEDIA_INVALID_PATH');
  });

  await test('HTTP 403/415: 非媒体与伪装媒体严格拦截', async () => {
    const rHtml = await httpRequest({ port, reqPath: q(wsHtml, wsDir) });
    assert.equal(rHtml.status, 403);
    assert.equal(rHtml.headers['x-cgui-error-code'], 'MEDIA_UNSUPPORTED_TYPE');

    // 裸隐藏文件 .png 拒收 403 MEDIA_UNSUPPORTED_TYPE
    const wsBareHiddenPng = path.join(wsDir, '.png');
    writeFileSync(wsBareHiddenPng, VALID_PNG);
    const rBareHidden = await httpRequest({ port, reqPath: q(wsBareHiddenPng, wsDir) });
    assert.equal(rBareHidden.status, 403);
    assert.equal(rBareHidden.headers['x-cgui-error-code'], 'MEDIA_UNSUPPORTED_TYPE');

    for (const fake of [wsFakePng, wsFakeMp4, wsFakeMp3, wsEmptyId3Mp3, wsXxeSvg]) {
      const r = await httpRequest({ port, reqPath: q(fake, wsDir) });
      assert.equal(r.status, 415, `expected 415 for ${fake}, got ${r.status}`);
      assert.equal(r.headers['x-cgui-error-code'], 'MEDIA_CONTENT_MISMATCH');
    }
  });

  await test('HTTP HEAD / Range 206 / 多区间与弱 ETag 回退 200 / 416', async () => {
    const rHead = await httpRequest({ port, method: 'HEAD', reqPath: q(wsMp4, wsDir) });
    assert.equal(rHead.status, 200);
    assert.equal(Number(rHead.headers['content-length']), largeMp4.length);
    assert.equal(rHead.body.length, 0);
    const etag = rHead.headers.etag;
    assert.ok(etag && etag.startsWith('"'));

    const r206 = await httpRequest({ port, reqPath: q(wsMp4, wsDir), headers: { Range: 'bytes=0-1023' } });
    assert.equal(r206.status, 206);
    assert.equal(r206.headers['content-range'], `bytes 0-1023/${largeMp4.length}`);
    assert.equal(r206.body.length, 1024);

    // 多区间回退 200 全量
    const rMulti = await httpRequest({ port, reqPath: q(wsMp4, wsDir), headers: { Range: 'bytes=0-10,20-30' } });
    assert.equal(rMulti.status, 200);
    assert.equal(rMulti.body.length, largeMp4.length);

    // 弱 ETag If-Range 回退 200 全量
    const rWeak = await httpRequest({ port, reqPath: q(wsMp4, wsDir), headers: { Range: 'bytes=0-1023', 'If-Range': `W/${etag}` } });
    assert.equal(rWeak.status, 200);
    assert.equal(rWeak.body.length, largeMp4.length);

    // 越界 Range 返 416
    const r416 = await httpRequest({ port, reqPath: q(wsMp4, wsDir), headers: { Range: `bytes=${largeMp4.length + 100}-` } });
    assert.equal(r416.status, 416);
    assert.equal(r416.headers['x-cgui-error-code'], 'MEDIA_RANGE_NOT_SATISFIABLE');
  });

  await test('HTTP 403 跨站拦截（Origin / Sec-Fetch-Site）', async () => {
    const rCross = await httpRequest({
      port,
      reqPath: q(wsPng, wsDir),
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(rCross.status, 403);
  });

  await test('0.2.509 G-3 & D-2: readRegisteredImageSavePaths 剥 UTF-8 BOM 且 /api/screenshot/capabilities 下发宿主能力', async () => {
    const bomFile = path.join(isoHome, 'bom-image-providers.json');
    writeFileSync(bomFile, `\uFEFF${JSON.stringify([{ name: 'p1', savePath: wsDir }, { name: 'p2', savePath: '  ' }])}`, 'utf8');
    const paths = await readRegisteredImageSavePaths(bomFile);
    assert.deepEqual(paths, [wsDir]);

    const cap = await httpRequest({ port, reqPath: '/api/screenshot/capabilities' });
    assert.equal(cap.status, 200);
    const parsedCap = JSON.parse(cap.body.toString('utf8'));
    assert.equal(parsedCap.platform, process.platform);
    assert.equal(parsedCap.supported, process.platform === 'darwin' || process.platform === 'win32');
  });
} finally {
  if (srvProc && !srvProc.killed) {
    srvProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (!srvProc.killed) {
      try { srvProc.kill('SIGKILL'); } catch {}
    }
  }
  rmSync(isoHome, { recursive: true, force: true });
  rmSync(uploadTestFile, { force: true });
}

console.log(`\ncheck-r343-inline-media-server: ${passed} passed, 0 failed`);
