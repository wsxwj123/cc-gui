#!/usr/bin/env node
// r368 白盒单测与源码守卫：任意文件预览统一「打开所在路径」按钮（P1-PREVIEW-REVEAL-01）
// 覆盖：
// 1. isRevealAllowed 严格 Fail-Closed（未解析 / 公网各 profile / 非本机均 false，仅 resolved && isLocal===true 为 true）；
// 2. isTempUploadAttachmentPath & canRevealLocalPath 跨平台路径白名单（含混合斜杠拦截、Win 长路径放行/UNC与设备拒绝、尾空格保护、cgui-attachments 过滤）；
// 3. revealFileOnDisk 多路分支（200 成功含尾空格原样发送 / 403 业务失败 / 500 兜底 / 网络异常 / 空串短路）；
// 4. 源码守卫（无直引 lucide-react、无裸 text-[var(--fs-*)]、公共 useRevealFile Hook、全宿主完整覆盖与去重、图标分化、ImagePanel/ImageLightbox/ArtifactsPanel 闭环）。
// Run: node tests/unit/check-r368-preview-reveal-path.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isRevealAllowed,
  isTempUploadAttachmentPath,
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

await check('2. isTempUploadAttachmentPath 与 canRevealLocalPath 跨平台边界校验', () => {
  const localAuth = { resolved: true, isLocal: true };
  const restrictedAuth = { resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'readonly-approve' };
  const pendingAuth = { resolved: false, isLocal: false };

  // 临时上传附件目录识别（跨平台、大小写不敏感、不误伤普通目录）
  assert.equal(isTempUploadAttachmentPath('/var/folders/ab/cgui-attachments/img.png'), true);
  assert.equal(isTempUploadAttachmentPath('C:\\Users\\demo\\AppData\\Local\\Temp\\CGUI-Attachments\\img.png'), true);
  assert.equal(isTempUploadAttachmentPath('/Users/demo/project/chart.png'), false);
  assert.equal(isTempUploadAttachmentPath('/Users/demo/my-cgui-attachments-notes/chart.png'), false);
  assert.equal(isTempUploadAttachmentPath(''), false);
  assert.equal(isTempUploadAttachmentPath(null), false);

  // 合法 POSIX / Windows 常规绝对路径 / Windows 本地长路径 / 合法尾空格文件名
  for (const good of [
    '/Users/demo/project/demo.js',
    '/a.png',
    '/tmp/report.html ',
    'C:\\Users\\demo\\chart.png',
    'D:/work/notes.md',
    'c:\\a.txt',
    '\\\\?\\C:\\Users\\demo\\very-long-file.txt',
    '\\\\?\\D:/work/report.html',
  ]) {
    assert.equal(canRevealLocalPath(good, localAuth), true, `应放行合法本地路径: ${good}`);
  }

  // cgui-attachments 临时上传路径默认拦截，仅显式 allowTempUpload: true 时放行
  assert.equal(canRevealLocalPath('/var/folders/xx/cgui-attachments/upload.png', localAuth), false);
  assert.equal(canRevealLocalPath('C:\\Temp\\cgui-attachments\\upload.png', localAuth), false);
  assert.equal(canRevealLocalPath('/var/folders/xx/cgui-attachments/upload.png', localAuth, { allowTempUpload: true }), true);

  // 非本机或未解析态一律拦截
  assert.equal(canRevealLocalPath('/Users/demo/project/demo.js', restrictedAuth), false);
  assert.equal(canRevealLocalPath('C:\\Users\\demo\\chart.png', pendingAuth), false);
  assert.equal(canRevealLocalPath('/Users/demo/project/demo.js', null), false);

  // 拦截空串 / 非字符串 / 相对路径 / 根路径 / 混合斜杠 / UNC / Win 设备与卷路径 / URL / 控制字符 / 前导空格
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
    '  /tmp/leading-space.txt',
    '//server/share/a.txt',
    '/\\server\\share\\a.txt',
    '\\\\server\\share\\a.txt',
    '\\\\?\\UNC\\server\\share\\a.txt',
    '\\\\?\\unc\\server\\share\\a.txt',
    '\\\\.\\PhysicalDrive0',
    '\\\\.\\C:\\a.txt',
    '\\\\?\\Volume{1234-5678}\\a.txt',
    '\\\\?\\C:\\',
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

await check('3. revealFileOnDisk 覆盖 200 成功(保留尾空格) / 403 失败 / 500 兜底 / 网络异常 / 空串短路', async () => {
  const origFetch = globalThis.fetch;
  try {
    // 3a. 200 成功且原样保留文件名末尾空格（禁止 trim 破坏合法 POSIX 文件名）
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      };
    };
    const trailingPath = '/tmp/trailing-space.txt ';
    const okRes = await revealFileOnDisk(trailingPath);
    assert.deepEqual(okRes, { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/files/reveal');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(calls[0].init.body), { path: trailingPath });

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

await check('4. 源码守卫：零直引 lucide-react、零裸 text-[var(--fs-*)]、公共 Hook 与全宿主闭环', () => {
  const touchedFiles = [
    'client/src/utils/revealFile.js',
    'client/src/hooks/useRevealFile.js',
    'client/src/components/FileExplorerPanel.jsx',
    'client/src/components/ChatInlineMedia.jsx',
    'client/src/components/ImageLightbox.jsx',
    'client/src/components/ImagePanel.jsx',
    'client/src/components/ArtifactPreview.jsx',
    'client/src/components/ArtifactsPanel.jsx',
    'client/src/components/OfficeMediaPreview.jsx',
  ];
  for (const rel of touchedFiles) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(src.includes("from 'lucide-react'"), false, `${rel} 禁止直引 lucide-react`);
    assert.equal(/\btext-\[var\(--fs-/.test(src), false, `${rel} 禁止裸 text-[var(--fs-*)]`);
  }

  // 公共 Hook 必须具备竞态序号与卸载防线及 remoteAuth 订阅
  const hookSrc = fs.readFileSync(path.join(root, 'client/src/hooks/useRevealFile.js'), 'utf8');
  assert.ok(hookSrc.includes('useStore((s) => s.remoteAuth)'), 'useRevealFile 必须订阅 remoteAuth');
  assert.ok(hookSrc.includes('reqSeqRef'), 'useRevealFile 必须维护 reqSeqRef 消除在途切文件竞态');
  assert.ok(hookSrc.includes('mountedRef'), 'useRevealFile 必须维护 mountedRef 防止卸载后写入');
  assert.ok(hookSrc.includes('customReveal'), 'useRevealFile 必须支持 customReveal');

  // 各宿主均须接入公共 useRevealFile 与对应 data-testid
  const hostChecks = [
    ['client/src/components/FileExplorerPanel.jsx', 'file-preview-reveal-btn'],
    ['client/src/components/ChatInlineMedia.jsx', 'inline-media-reveal-btn'],
    ['client/src/components/ImageLightbox.jsx', 'lightbox-reveal-btn'],
    ['client/src/components/ArtifactPreview.jsx', 'artifact-preview-reveal-btn'],
    ['client/src/components/ArtifactsPanel.jsx', 'artifacts-local-preview-reveal-btn'],
    ['client/src/components/ArtifactsPanel.jsx', 'artifact-action-reveal'],
    ['client/src/components/OfficeMediaPreview.jsx', 'office-error-reveal-btn'],
  ];
  for (const [rel, testId] of hostChecks) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(src.includes('useRevealFile'), `${rel} 必须复用公共 useRevealFile`);
    assert.ok(src.includes(`data-testid="${testId}"`), `${rel} 必须挂载 data-testid="${testId}"`);
  }

  // ImageLightbox：自订阅 remoteAuth、支持 onReveal / allowReveal 与 cgui-attachments 屏蔽
  const lbSrc = fs.readFileSync(path.join(root, 'client/src/components/ImageLightbox.jsx'), 'utf8');
  assert.ok(lbSrc.includes('useStore((s) => s.remoteAuth)'), 'ImageLightbox 必须自订阅 remoteAuth');
  assert.ok(lbSrc.includes('isRevealAllowed(remoteAuth)'), 'ImageLightbox 必须校验 isRevealAllowed(remoteAuth)');
  assert.ok(lbSrc.includes('onReveal = null'), 'ImageLightbox 必须提供 onReveal 可选 prop');
  assert.ok(lbSrc.includes('allowReveal = true'), 'ImageLightbox 必须提供 allowReveal 可选 prop');
  assert.ok(lbSrc.includes('isTempUploadAttachmentPath(path)'), 'ImageLightbox 必须过滤 cgui-attachments 临时上传路径');

  // ImagePanel：向 ImageLightbox 透传 onReveal 并复用 /api/image/reveal
  const imgPanelSrc = fs.readFileSync(path.join(root, 'client/src/components/ImagePanel.jsx'), 'utf8');
  assert.ok(imgPanelSrc.includes('onReveal={revealInLightbox}'), 'ImagePanel 必须向 ImageLightbox 透传 onReveal');
  assert.ok(imgPanelSrc.includes("fetch('/api/image/reveal'"), 'ImagePanel 必须复用 POST /api/image/reveal');

  // ArtifactsPanel：公网 Fail-Closed 门禁 + localPreview 接入 + 文案统一「打开所在路径」
  const artifactsSrc = fs.readFileSync(path.join(root, 'client/src/components/ArtifactsPanel.jsx'), 'utf8');
  assert.ok(artifactsSrc.includes('useStore((s) => s.remoteAuth)'), 'ArtifactsPanel 必须订阅 remoteAuth');
  assert.ok(artifactsSrc.includes('canRevealLocalPath'), 'ArtifactsPanel 必须接入 canRevealLocalPath');
  assert.ok(artifactsSrc.includes('data-testid="artifacts-local-preview-reveal-btn"'), 'ArtifactsPanel 本地预览顶栏必须补齐定位按钮');
  const actionRevealIdx = artifactsSrc.indexOf('data-testid="artifact-action-reveal"');
  assert.ok(actionRevealIdx > 0, 'ArtifactsPanel 必须保留 artifact-action-reveal');
  const actionRevealSlice = artifactsSrc.slice(actionRevealIdx, actionRevealIdx + 550);
  assert.ok(actionRevealSlice.includes('打开所在路径'), 'ArtifactsPanel artifact-action-reveal 文案应统一为「打开所在路径」');

  // ChatInlineMedia：图标分化（PanelRight 给右侧文件面板打开，FolderOpen 专留打开所在路径）
  const inlineMediaSrc = fs.readFileSync(path.join(root, 'client/src/components/ChatInlineMedia.jsx'), 'utf8');
  assert.ok(inlineMediaSrc.includes('PanelRight,'), 'ChatInlineMedia 必须从 Icon.jsx 导入 PanelRight');
  const openFileMatches = [...inlineMediaSrc.matchAll(/data-testid="inline-media-open-file"[\s\S]{0,900}?<\/button>/g)];
  assert.equal(openFileMatches.length, 3, 'ChatInlineMedia 应有 3 处 inline-media-open-file 按钮（视频/音频/图片卡）');
  for (const m of openFileMatches) {
    assert.ok(m[0].includes('<PanelRight'), 'inline-media-open-file 必须使用 PanelRight 图标避免与打开所在路径撞车');
    assert.equal(m[0].includes('<FolderOpen'), false, 'inline-media-open-file 不得复用 FolderOpen 图标');
  }
  const revealMatches = [...inlineMediaSrc.matchAll(/data-testid="inline-media-reveal-btn"[\s\S]{0,900}?<\/button>/g)];
  assert.equal(revealMatches.length, 3, 'ChatInlineMedia 应有 3 处 inline-media-reveal-btn 按钮（视频/音频/图片卡）');
  for (const m of revealMatches) {
    assert.ok(m[0].includes('<FolderOpen'), 'inline-media-reveal-btn 必须使用 FolderOpen 图标');
  }

  // FileExplorerPanel：内嵌 ArtifactPreview 必须传 hideRevealButton 去重，且 preview.error 分支包含定位按钮
  const explorerSrc = fs.readFileSync(path.join(root, 'client/src/components/FileExplorerPanel.jsx'), 'utf8');
  assert.ok(explorerSrc.includes('hideRevealButton'), 'FileExplorerPanel 内嵌 ArtifactPreview 必须传入 hideRevealButton 去重');
  const errBranchIdx = explorerSrc.indexOf('if (preview.error)');
  assert.ok(errBranchIdx > 0, 'FileExplorerPanel 应存在 preview.error 分支');
  assert.ok(
    explorerSrc.slice(errBranchIdx, errBranchIdx + 950).includes('data-testid="file-preview-reveal-btn"'),
    'FileExplorerPanel preview.error 分支应提供 file-preview-reveal-btn',
  );
  const artifactPreviewSrc = fs.readFileSync(path.join(root, 'client/src/components/ArtifactPreview.jsx'), 'utf8');
  assert.ok(artifactPreviewSrc.includes('hideRevealButton = false'), 'ArtifactPreview 必须支持 hideRevealButton prop');
});

console.log(`\ncheck-r368-preview-reveal-path: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
