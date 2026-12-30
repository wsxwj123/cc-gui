#!/usr/bin/env node
// r368 白盒单测与源码守卫：任意文件预览统一「打开所在路径」按钮（P1-PREVIEW-REVEAL-01）
// 覆盖：
// 1. isRevealAllowed 严格 Fail-Closed（未解析 / 公网各 profile / 非本机均 false，仅 resolved && isLocal===true 为 true）；
// 2. canRevealLocalPath 路径白名单（POSIX / Windows 绝对路径放行，相对路径 / URL / UNC / 控制字符 / 空串拦截）；
// 3. revealFileOnDisk 三路分支（200 成功 / 403 业务失败 / 500 无文案回退 / 网络异常 / 空串短路）；
// 4. 源码守卫（无直引 lucide-react、无裸 text-[var(--fs-*)]、各宿主均接入统一工具与 testid）。
// Run: node tests/unit/check-r368-preview-reveal-path.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isRevealAllowed,
  canRevealLocalPath,
  revealFileOnDisk,
} from '../../client/src/utils/revealFile.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.message || err)}`);
  }
}

await check('1. isRevealAllowed 严格 Fail-Closed', () => {
  assert.equal(isRevealAllowed(undefined), false);
  assert.equal(isRevealAllowed(null), false);
  assert.equal(isRevealAllowed({}), false);
  assert.equal(isRevealAllowed({ resolved: false, isLocal: true }), false);
  assert.equal(isRevealAllowed({ resolved: false, isLocal: false }), false);
  assert.equal(isRevealAllowed({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'readonly-approve' }), false);
  assert.equal(isRevealAllowed({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'standard' }), false);
  assert.equal(isRevealAllowed({ resolved: true, isLocal: false, viaTunnel: false, accessProfile: 'lan-parity' }), false);
  assert.equal(isRevealAllowed({ resolved: true, isLocal: 'true' }), false);
  assert.equal(isRevealAllowed({ resolved: true, isLocal: true }), true);
  assert.equal(isRevealAllowed({ resolved: true, isLocal: true, viaTunnel: false, accessProfile: null }), true);
});

await check('2. canRevealLocalPath 精准区分绝对路径与非法输入', () => {
  const localAuth = { resolved: true, isLocal: true };
  const restrictedAuth = { resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'readonly-approve' };
  const pendingAuth = { resolved: false, isLocal: false };

  // 合法 POSIX & Windows 绝对路径
  assert.equal(canRevealLocalPath('/Users/demo/project/demo.js', localAuth), true);
  assert.equal(canRevealLocalPath('/a.png', localAuth), true);
  assert.equal(canRevealLocalPath('  /tmp/report.html  ', localAuth), true);
  assert.equal(canRevealLocalPath('C:\\Users\\demo\\chart.png', localAuth), true);
  assert.equal(canRevealLocalPath('D:/work/notes.md', localAuth), true);
  assert.equal(canRevealLocalPath('c:\\a.txt', localAuth), true);

  // 非本机或未解析态一律拦截
  assert.equal(canRevealLocalPath('/Users/demo/project/demo.js', restrictedAuth), false);
  assert.equal(canRevealLocalPath('C:\\Users\\demo\\chart.png', pendingAuth), false);
  assert.equal(canRevealLocalPath('/Users/demo/project/demo.js', null), false);

  // 拦截空串 / 非字符串 / 相对路径 / 根路径 / UNC / URL / 控制字符
  for (const bad of [
    '',
    '   ',
    null,
    undefined,
    123,
    'demo.js',
    './demo.js',
    '../demo.js',
    'subdir/demo.js',
    'C:relative.txt',
    '/',
    'C:\\',
    'C:/',
    '//server/share/a.txt',
    '\\\\server\\share\\a.txt',
    'http://example.com/a.png',
    'https://example.com/a.png',
    'data:image/png;base64,iVBORw0KGgo=',
    'blob:http://127.0.0.1:6677/abc',
    'file:///Users/demo/a.txt',
    '/tmp/bad\x00file.txt',
    '/tmp/bad\nfile.txt',
  ]) {
    assert.equal(canRevealLocalPath(bad, localAuth), false, `应拦截非法路径: ${String(bad)}`);
  }
});

await check('3. revealFileOnDisk 覆盖 200 成功 / 403 失败 / 500 兜底 / 网络异常 / 空串短路', async () => {
  const origFetch = globalThis.fetch;
  try {
    // 3a. 200 成功
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      };
    };
    const okRes = await revealFileOnDisk('  /tmp/demo.js  ');
    assert.deepEqual(okRes, { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/files/reveal');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(calls[0].init.body), { path: '/tmp/demo.js' });

    // 3b. 403 业务拒绝
    globalThis.fetch = async () => ({
      ok: false,
      status: 403,
      json: async () => ({
        ok: false,
        code: 'FILE_REVEAL_FORBIDDEN',
        error: '该路径受安全策略保护，禁止定位',
      }),
    });
    const denyRes = await revealFileOnDisk('/Users/demo/.ssh/id_rsa');
    assert.deepEqual(denyRes, {
      ok: false,
      status: 403,
      code: 'FILE_REVEAL_FORBIDDEN',
      error: '该路径受安全策略保护，禁止定位',
    });

    // 3c. 非 JSON 或无 error 文案回退中文 HTTP 提示
    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
      json: async () => { throw new Error('invalid json'); },
    });
    const err500 = await revealFileOnDisk('/tmp/demo.js');
    assert.equal(err500.ok, false);
    assert.equal(err500.status, 500);
    assert.equal(err500.error, '定位文件失败（HTTP 500）');

    // 3d. 网络异常捕获
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    const netErr = await revealFileOnDisk('/tmp/demo.js');
    assert.equal(netErr.ok, false);
    assert.equal(netErr.error, '定位文件失败：网络异常');

    // 3e. 空串直接短路不调 fetch
    let called = false;
    globalThis.fetch = async () => { called = true; throw new Error('should not call'); };
    const emptyRes = await revealFileOnDisk('   ');
    assert.equal(called, false);
    assert.equal(emptyRes.ok, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

await check('4. 源码守卫：零直引 lucide-react、零裸 text-[var(--fs-*)]、各预览宿主完整接入', () => {
  const touchedFiles = [
    'client/src/utils/revealFile.js',
    'client/src/components/FileExplorerPanel.jsx',
    'client/src/components/ChatInlineMedia.jsx',
    'client/src/components/ImageLightbox.jsx',
    'client/src/components/ArtifactPreview.jsx',
    'client/src/components/OfficeMediaPreview.jsx',
  ];
  for (const rel of touchedFiles) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(src.includes("from 'lucide-react'"), false, `${rel} 禁止直引 lucide-react`);
    assert.equal(/\btext-\[var\(--fs-/.test(src), false, `${rel} 禁止裸 text-[var(--fs-*)]`);
  }

  const hostChecks = [
    ['client/src/components/FileExplorerPanel.jsx', 'file-preview-reveal-btn'],
    ['client/src/components/ChatInlineMedia.jsx', 'inline-media-reveal-btn'],
    ['client/src/components/ImageLightbox.jsx', 'lightbox-reveal-btn'],
    ['client/src/components/ArtifactPreview.jsx', 'artifact-preview-reveal-btn'],
    ['client/src/components/OfficeMediaPreview.jsx', 'office-error-reveal-btn'],
  ];
  for (const [rel, testId] of hostChecks) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(src.includes('canRevealLocalPath'), `${rel} 必须使用 canRevealLocalPath`);
    assert.ok(src.includes('revealFileOnDisk'), `${rel} 必须使用 revealFileOnDisk`);
    assert.ok(src.includes(`data-testid="${testId}"`), `${rel} 必须挂载 data-testid="${testId}"`);
  }

  // ImageLightbox 必须在内部订阅 remoteAuth 进行 Fail-Closed 兜底，防调用方漏传 isRestricted
  const lbSrc = fs.readFileSync(path.join(root, 'client/src/components/ImageLightbox.jsx'), 'utf8');
  assert.ok(lbSrc.includes('useStore((s) => s.remoteAuth)'), 'ImageLightbox 必须自订阅 remoteAuth');
  assert.ok(lbSrc.includes('isRevealAllowed(remoteAuth)'), 'ImageLightbox 必须校验 isRevealAllowed(remoteAuth)');
});

console.log(`\ncheck-r368-preview-reveal-path: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
