#!/usr/bin/env node
// r347 白盒单元测试：覆盖 CGUI_CTX_V1 32 KiB 预算器、Emoji 代理对安全截断、配额优先级、
// 三态编辑往返与 restoredGroupId 防残影、防伪造/ZWSP 守卫、视觉视口坐标 Fail-Closed 及本地 HTML 隔离静态服。
// Run: node tests/unit/check-r347-visual-annotations.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import {
  CONTEXT_CHIP_LIMITS,
  basenameCrossPlatform,
  canSendAnnotatedMessage,
  extractSafeColorSwatch,
  normalizePathForCompare,
  resolveCanvasEscAction,
  shouldChipPopoverHandleEsc,
  truncateByEscapedUtf8Bytes,
  utf8ByteLength,
} from '../../client/src/utils/contextChips.js';
import {
  LOCAL_HTML_PICKER_CHANNEL,
  buildLocalHtmlPickerScript,
  sanitizePickerSvgCrop,
} from '../../client/src/utils/htmlPreviewBridge.js';
import {
  clearCanvasRecomposeGen,
  computeVisualToBitmapTransform,
  mapVisualRectToBitmap,
  runGuardedCanvasRecompose,
} from '../../client/src/utils/canvasCompose.js';
import { buildPickerBridgeScript } from '../../server/services/web-preview-proxy.js';
import { PREVIEW_CHANNEL } from '../../server/utils/web-preview-guard.js';
import {
  CTX_ENVELOPE_START,
  ZWSP_GUARD,
  buildContextAwareMessage,
  encodeContextEnvelope,
  guardPlainTextAgainstEnvelope,
  parseContextEnvelope,
  removeChipWithRestoredGroupSync,
  stripGuardLeadingZwsp,
  unpackMessageForComposerEdit,
} from '../../client/src/utils/contextChipEnvelope.js';
import { readBlockSnippet } from '../../client/src/utils/markdownBlockSnippet.js';
import {
  LOCAL_PREVIEW_STRICT_CSP,
  STATIC_ALLOWED_EXT_MIME,
  createLocalFilePreviewSession,
  destroyLocalFilePreviewSession,
  findLocalFilePreviewSessionByUrl,
  getActiveLocalFilePreviewPorts,
  shutdownLocalFilePreviews,
} from '../../server/services/local-file-preview.js';
import {
  LOCK_CAGE_FREEZE_SCRIPT,
  ManagedBrowserInstance,
  collectCdpFallbackSensitiveBoxIds,
  collectDynamicProtectedPorts,
} from '../../server/services/managed-browser-controller.js';
import { projectDirNameOf } from '../../server/utils/safe-path.js';

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack || err).split('\n').slice(0, 4).join('\n      ')}`);
  }
}

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function httpGetRaw(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request({
      hostname: u.hostname,
      port: Number(u.port),
      path: `${u.pathname}${u.search}`,
      method: 'GET',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

console.log('r347 可视化画布标注与结构化上下文芯片白盒单元测试');

await check('1. 满载 20 张极端含中文/Emoji 代理对芯片 + 3 组 composites 严格 <= 32 KiB 且零孤立代理对', () => {
  const longEmoji = '修改按钮样式🚀👨‍👩‍👧‍👦中文说明✨'.repeat(80);
  const chips = Array.from({ length: 20 }, (_, idx) => ({
    id: `chip-${idx + 1}`,
    kind: idx % 2 === 0 ? 'canvas-element' : 'code-comment',
    badgeIndex: idx + 1,
    title: `组件卡片_${idx + 1}_🚀${'长标题'.repeat(20)}`,
    filePath: `/workspace/src/pages/module-${idx % 3}/Component.jsx`,
    lineLabel: `L${idx + 10}`,
    selector: `main > section.hero-grid:nth-of-type(${idx + 1}) > div.card-wrapper > button.primary-cta`,
    note: `${idx + 1}:${longEmoji}`,
    snippet: `const val_${idx} = "${'代码块片段🚀'.repeat(40)}";`,
    computedStyles: [
      { prop: 'color', value: 'rgb(30, 41, 59)' },
      { prop: 'background-color', value: '#2563eb' },
      { prop: 'font-size', value: '14px' },
      { prop: 'padding', value: '8px 16px' },
    ],
    _groupShortId: `g${(idx % 3) + 1}`,
    _cropIdx: idx < 10 ? idx + 3 : undefined,
  }));
  const composites = [
    { g: 'g1', idx: 0 },
    { g: 'g2', idx: 1 },
    { g: 'g3', idx: 2 },
  ];
  const encoded = encodeContextEnvelope({ chips, composites, userText: '请按标注逐项调整🚀' });
  assert.ok(encoded.metaBytes <= CONTEXT_CHIP_LIMITS.MAX_META_JSON_BYTES, `metaBytes=${encoded.metaBytes} 超过 32 KiB`);
  assert.ok(encoded.envelopeBytes <= CONTEXT_CHIP_LIMITS.MAX_META_JSON_BYTES, `envelopeBytes=${encoded.envelopeBytes} 超过 32 KiB`);
  assert.equal(hasLoneSurrogate(encoded.fullText), false, '不得产生孤立代理对');

  const fakeAtts = Array.from({ length: 14 }, (_, i) => ({
    kind: 'image',
    path: `/uploads/img-${i}.png`,
    name: `img-${i}.png`,
    bytes: 1024,
  }));
  const parsed = parseContextEnvelope(encoded.fullText, fakeAtts, { role: 'user' });
  assert.ok(parsed, '应成功反解析');
  assert.equal(parsed.cards.length, 20, '20 张芯片骨架必须完整保留');
  assert.equal(parsed.composites.length, 3, '3 组合成图必须完整保留');
  assert.equal(parsed.cleanText, '请按标注逐项调整🚀');
});

await check('2. truncateByEscapedUtf8Bytes 码点步进截断零孤立代理对且严守字节上限', () => {
  const sample = 'A🚀B👨‍👩‍👧‍👦C"\\\n中文测试🚀'.repeat(10);
  for (const limit of [5, 7, 11, 16, 31, 64]) {
    const out = truncateByEscapedUtf8Bytes(sample, limit);
    assert.equal(hasLoneSurrogate(out), false, `limit=${limit} 出现孤立代理对`);
    assert.ok(utf8ByteLength(JSON.stringify(out)) - 2 <= limit, `limit=${limit} 转义字节超限`);
  }
});

await check('3. parseContextEnvelope 防助手伪造、防非偏移 0、防越界附件索引与超 6 组 composites', () => {
  const encoded = encodeContextEnvelope({
    chips: [{ id: 'c1', kind: 'canvas-element', title: '按钮', selector: '#ok', _cropIdx: 0, _groupShortId: 'g1' }],
    composites: [{ g: 'g1', idx: 1 }],
    userText: '正文',
  });
  const atts = [
    { kind: 'image', path: '/uploads/crop.png', name: 'crop.png' },
    { kind: 'image', path: '/uploads/comp.png', name: 'comp.png' },
  ];
  assert.equal(parseContextEnvelope(encoded.fullText, atts, { role: 'assistant' }), null, 'assistant 角色禁止解析');
  assert.equal(parseContextEnvelope(`前缀\n${encoded.fullText}`, atts, { role: 'user' }), null, '非偏移 0 禁止解析');

  // 越界索引：仅提供 1 个附件，idx=1 越界时丢弃越界合成图但不崩溃
  const parsedShort = parseContextEnvelope(encoded.fullText, [atts[0]], { role: 'user' });
  assert.ok(parsedShort);
  assert.equal(parsedShort.composites.length, 0, '越界 composite idx 必须被忽略');
  assert.equal(parsedShort.cards[0].cropAttachment?.path, '/uploads/crop.png');

  // 越界 cropIdx 必须被丢弃
  const parsedEmpty = parseContextEnvelope(encoded.fullText, [], { role: 'user' });
  assert.equal(parsedEmpty.cards[0].cropAttachment, null, '越界 cropIdx 不得绑定附件');
});

await check('4. ZWSP 防碰撞守卫与剥离：绝不误剥正文中间合法零宽空格，多轮往返不叠加', () => {
  const spoof = `${CTX_ENVELOPE_START}\n伪造内容`;
  const guarded = guardPlainTextAgainstEnvelope(spoof);
  assert.ok(guarded.startsWith(ZWSP_GUARD));
  assert.equal(parseContextEnvelope(guarded, [], { role: 'user' }), null, '带防碰撞前缀的文本不得被解析为信封');
  assert.equal(stripGuardLeadingZwsp(guarded), spoof);
  // 已带 1 个前导 ZWSP 的正文再编辑送出不会叠加 2 个
  const guardedTwice = guardPlainTextAgainstEnvelope(stripGuardLeadingZwsp(guarded));
  assert.equal(guardedTwice, guarded);
  // 正文中间的合法零宽空格保留
  const midZwsp = `hello${ZWSP_GUARD}world`;
  assert.equal(stripGuardLeadingZwsp(midZwsp), midZwsp);
});

await check('5. 配额优先级（用户普通图 > 合成图 > 局部图）与三态重新编辑往返/删卡去残影', async () => {
  let uploadCalls = 0;
  const uploadBlobFn = async (blob, name) => {
    uploadCalls += 1;
    return { kind: 'image', path: `/uploads/${uploadCalls}-${name}`, name, bytes: blob.size || 512 };
  };
  // 18 张用户普通附件，剩余仅 2 个槽位：优先装 1 张合成图 + 1 张局部图，第 2 张局部图按配额优雅降级
  const normalAttachments = Array.from({ length: 18 }, (_, i) => ({
    kind: 'image',
    path: `/uploads/user-${i}.png`,
    name: `user-${i}.png`,
    bytes: 1000,
  }));
  const fakeBlob = new Blob([new Uint8Array(600)], { type: 'image/png' });
  const chips = [
    { id: 'a1', kind: 'canvas-element', badgeIndex: 1, groupKey: 'grp-1', title: '按钮A', selector: '#a', cropBlob: fakeBlob },
    { id: 'a2', kind: 'canvas-element', badgeIndex: 2, groupKey: 'grp-1', title: '按钮B', selector: '#b', cropBlob: fakeBlob },
  ];
  const packed = await buildContextAwareMessage({
    text: '修改这两处',
    chips,
    normalAttachments,
    canvasSnapshots: { 'grp-1': { compositeBlob: fakeBlob } },
    uploadBlobFn,
  });
  assert.equal(packed.attachments.length, 20, '严格遵守 20 张总上限');
  assert.equal(uploadCalls, 2, '剩余 2 槽应分配给 1 张合成图 + 1 张局部图');
  assert.equal(packed.composites.length, 1, '合成图优先于第 2 张局部图');

  // 重新编辑解包往返 3 轮：未删卡直接复用原合成图（0 次新上传），普通附件不翻倍
  let curText = packed.text;
  let curAtts = packed.attachments;
  for (let round = 0; round < 3; round += 1) {
    const unpacked = unpackMessageForComposerEdit({ text: curText, attachments: curAtts, role: 'user' });
    assert.equal(unpacked.cleanText, '修改这两处');
    assert.equal(unpacked.normalAttachments.length, 18);
    assert.equal(unpacked.chips.length, 2);
    assert.ok(unpacked.chips[0].restoredGroupId, '应携带 restoredGroupId');
    assert.ok(unpacked.chips[0].restoredCompositeAttachment?.path, '应承接原合成图附件');

    const prevUploads = uploadCalls;
    const repacked = await buildContextAwareMessage({
      text: unpacked.cleanText,
      chips: unpacked.chips,
      normalAttachments: unpacked.normalAttachments,
      uploadBlobFn,
    });
    assert.equal(uploadCalls, prevUploads, `第 ${round + 1} 轮编辑重发不应触发重复上传`);
    assert.equal(repacked.attachments.length, 20);
    curText = repacked.text;
    curAtts = repacked.attachments;
  }

  // 删掉还原组内其中 1 张芯片后，剩余同组芯片自动剥离过期合成图防残影
  const unpackedDel = unpackMessageForComposerEdit({ text: curText, attachments: curAtts, role: 'user' });
  const { nextChips: afterRemove, removed } = removeChipWithRestoredGroupSync(unpackedDel.chips, unpackedDel.chips[0].id);
  assert.ok(removed);
  assert.equal(afterRemove.length, 1);
  assert.equal(afterRemove[0].restoredCompositeAttachment, null, '删去同组部分芯片后必须清空过期合成图');
});

await check('6. 视觉视口坐标映射到物理位图与非正尺寸 Fail-Closed', () => {
  assert.equal(computeVisualToBitmapTransform({ viewportWidth: 0, viewportHeight: 600, bitmapWidth: 1200, bitmapHeight: 1200 }), null);
  assert.equal(computeVisualToBitmapTransform({ viewportWidth: 800, viewportHeight: 600, bitmapWidth: -1, bitmapHeight: 1200 }), null);
  const tf = computeVisualToBitmapTransform({ viewportWidth: 800, viewportHeight: 600, bitmapWidth: 1600, bitmapHeight: 1200 });
  assert.ok(tf);
  const mapped = mapVisualRectToBitmap({ left: 100, top: 50, width: 200, height: 40 }, tf);
  assert.deepEqual(mapped, { x: 200, y: 100, w: 400, h: 80 });
});

await check('7. 安全色块解析、Send 防空发与纯 T 文字放行、跨平台路径归一', () => {
  assert.equal(extractSafeColorSwatch('color', '#2563eb'), '#2563eb');
  assert.equal(extractSafeColorSwatch('background-color', 'rgb(16, 185, 129)'), 'rgb(16, 185, 129)');
  assert.equal(extractSafeColorSwatch('color', 'url(javascript:alert(1))'), null);
  assert.equal(extractSafeColorSwatch('font-size', '#fff'), null);

  assert.equal(canSendAnnotatedMessage({ text: '', chips: [{ kind: 'canvas-draw', note: '' }] }), false, '无文字画笔应禁发');
  assert.equal(canSendAnnotatedMessage({ text: '', chips: [{ kind: 'canvas-text', canvasLabel: '改这里' }] }), true, '纯 T 文字应放行');
  assert.equal(canSendAnnotatedMessage({ text: '调整间距', chips: [{ kind: 'canvas-draw', note: '' }] }), true, '有输入框文字应放行');

  assert.equal(basenameCrossPlatform('C:\\Users\\dev\\index.html'), 'index.html');
  assert.equal(normalizePathForCompare('\\\\?\\C:\\Foo\\Bar\\'), 'c:/foo/bar');
  assert.equal(normalizePathForCompare('/private/var/folders/a/b.png'), '/var/folders/a/b.png');
});

await check('8. local-file-preview 24 项静态白名单、严格 CSP、根目录/$HOME/未登记工作区硬拦截与空会话释放', async () => {
  assert.equal(Object.keys(STATIC_ALLOWED_EXT_MIME).length, 24, '静态资源白名单必须恰好为 24 项');
  assert.ok(LOCAL_PREVIEW_STRICT_CSP.includes("form-action 'self'"), 'CSP 必须含 form-action self');
  assert.ok(LOCAL_PREVIEW_STRICT_CSP.includes("object-src 'none'"), 'CSP 必须含 object-src none');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r347-unit-'));
  const htmlPath = path.join(tmpRoot, 'index.html');
  fs.writeFileSync(htmlPath, '<!doctype html><html><body><h1>Hi</h1></body></html>', 'utf8');

  try {
    // 拒绝 $HOME 根路径
    const homeAttempt = await createLocalFilePreviewSession({
      filePath: path.join(os.homedir(), 'index.html'),
      workspaceRoot: os.homedir(),
    });
    assert.equal(homeAttempt.ok, false);
    assert.equal(homeAttempt.status, 403);

    // 拒绝系统根 /
    const rootAttempt = await createLocalFilePreviewSession({
      filePath: '/index.html',
      workspaceRoot: '/',
    });
    assert.equal(rootAttempt.ok, false);
    assert.equal(rootAttempt.status, 403);

    // 未登记临时目录一律 403 拒收
    const unregisteredAttempt = await createLocalFilePreviewSession({
      filePath: htmlPath,
      workspaceRoot: tmpRoot,
    });
    assert.equal(unregisteredAttempt.ok, false);
    assert.equal(unregisteredAttempt.status, 403);

    // 销毁不存在的 sessionId 幂等不报错
    const del = await destroyLocalFilePreviewSession('nonexistent-session-id');
    assert.equal(del.ok, true);
    assert.equal(del.closed, false);
  } finally {
    await shutdownLocalFilePreviews();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function createMockBrowserInstance() {
  const fakeWs = new EventEmitter();
  fakeWs.readyState = 1;
  fakeWs.send = () => {};
  fakeWs.close = () => {};
  fakeWs.terminate = () => {};
  const inst = new ManagedBrowserInstance({
    profileId: 'unit-test',
    kernelKind: 'chrome',
    ws: fakeWs,
    debugPort: 0,
    displayMode: 'embedded',
  });
  return inst;
}

function withIsolatedRegisteredWorkspace(fn) {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r347-home-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r347-ws-'));
  const wsReal = fs.realpathSync(wsDir);
  const encodedName = projectDirNameOf(wsReal);
  const projDir = path.join(tmpHome, '.claude', 'projects', encodedName);
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(
    path.join(projDir, '.cgui-meta.json'),
    JSON.stringify({ cwd: wsReal, addedAt: Date.now() }),
    'utf8',
  );
  process.env.HOME = tmpHome;
  return Promise.resolve()
    .then(() => fn({ tmpHome, wsDir, wsReal }))
    .finally(async () => {
      await shutdownLocalFilePreviews();
      process.env.HOME = prevHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    });
}

await check('9. [M1] 阶段 2 剩余 <=150ms 强制 Fail-Closed 与同源子帧敏感/闭合 Shadow 整框遮蔽兜底', async () => {
  // 9a) 子帧遍历兜底：命中闭合 Shadow / 跨源嵌套 / 高敏控件时压入外层 iframe backendNodeId，无法定位外层 iframe 时 Fail-Closed
  const treeWithChildClosedAndPwd = {
    nodeType: 9,
    children: [{
      nodeType: 1,
      localName: 'iframe',
      backendNodeId: 777,
      contentDocument: {
        nodeType: 9,
        children: [
          { nodeType: 1, localName: 'div', backendNodeId: 801, shadowRoots: [{ shadowRootType: 'closed' }] },
          { nodeType: 1, localName: 'input', backendNodeId: 802, attributes: ['type', 'password'] },
          { nodeType: 1, localName: 'iframe', backendNodeId: 803 },
        ],
      },
    }],
  };
  const scanOk = collectCdpFallbackSensitiveBoxIds(treeWithChildClosedAndPwd);
  assert.equal(scanOk.failClosed, false);
  assert.deepEqual([...new Set(scanOk.extraBoxIds)], [777], '子帧命中敏感/闭 Shadow/跨源嵌套时必须压入外层 iframe backendNodeId');

  // 无法定位外层 iframe backendNodeId 时强制 Fail-Closed
  const treeMissingOuterId = {
    nodeType: 9,
    children: [{
      nodeType: 1,
      localName: 'iframe',
      contentDocument: {
        nodeType: 9,
        children: [{ nodeType: 1, localName: 'input', backendNodeId: 901, attributes: ['type', 'password'] }],
      },
    }],
  };
  const scanMissing = collectCdpFallbackSensitiveBoxIds(treeMissingOuterId);
  assert.equal(scanMissing.failClosed, true, '子帧命中敏感但缺失外层 iframe backendNodeId 时必须 Fail-Closed');

  // 9b) 阶段 2 剩余 <=150ms 时绝不 Fail-Open 跳过截帧（不得调用 Page.captureScreenshot）
  const inst = createMockBrowserInstance();
  inst.tabs.set('t1', { tabId: 't1', sessionId: 's1', title: 'Test', url: 'http://localhost:3000/' });
  inst.sessions.set('s1', { sessionId: 's1', targetId: 't1', type: 'page', domEnabled: true });
  let screenshotCalled = false;
  let getDocCalled = false;
  inst.sendCdp = async (method) => {
    if (method === 'Runtime.evaluate') {
      // 消耗超过 1380ms，使 1500ms 预算剩余 <=150ms
      await new Promise((r) => setTimeout(r, 1390));
      return { result: { value: { failClosed: false, totalNodes: 10, candCount: 0, layoutRects: [] } } };
    }
    if (method === 'DOM.getDocument') {
      getDocCalled = true;
      return { root: { nodeType: 9, children: [] } };
    }
    if (method === 'Page.captureScreenshot') {
      screenshotCalled = true;
      return { data: '' };
    }
    return {};
  };
  const res = await inst._captureAnnotatedBaseImpl('t1', { dpr: 1 });
  assert.equal(res.failClosedAll, true, '阶段 2 剩余 <=150ms 时必须强制 failClosedAll=true');
  assert.equal(getDocCalled, false, '剩余 <=150ms 时不应继续调用 DOM.getDocument');
  assert.equal(screenshotCalled, false, '阶段 2 未通过时严禁进入阶段 3 截图');
});

await check('10. [M2] collectDynamicProtectedPorts() 自动包含活跃本地 HTML 预览端口并在销毁后释放', async () => {
  await withIsolatedRegisteredWorkspace(async ({ wsReal }) => {
    const htmlPath = path.join(wsReal, 'demo.html');
    fs.writeFileSync(htmlPath, '<!doctype html><html><body>Demo</body></html>', 'utf8');
    const created = await createLocalFilePreviewSession({ filePath: htmlPath, workspaceRoot: wsReal });
    assert.equal(created.ok, true, `预期创建成功，实得: ${JSON.stringify(created)}`);
    const previewPort = Number(new URL(created.previewUrl).port);
    assert.ok(previewPort > 0);

    const protectedNow = collectDynamicProtectedPorts();
    assert.ok(protectedNow.includes(previewPort), `collectDynamicProtectedPorts 必须包含活跃预览端口 ${previewPort}`);

    await destroyLocalFilePreviewSession(created.sessionId);
    const protectedAfter = collectDynamicProtectedPorts();
    assert.equal(protectedAfter.includes(previewPort), false, '销毁本地预览会话后端口应从动态受保护列表移除');
  });
});

await check('11. [M3] _handleTabDestroyed 自动释放非预期关闭锁定标签的映射/静态端口/独立上下文，detachedFromTarget 清理 closedShadowEvents', async () => {
  await withIsolatedRegisteredWorkspace(async ({ wsReal }) => {
    const htmlPath = path.join(wsReal, 'cage.html');
    fs.writeFileSync(htmlPath, '<!doctype html><html><body>Cage</body></html>', 'utf8');
    const created = await createLocalFilePreviewSession({ filePath: htmlPath, workspaceRoot: wsReal });
    assert.equal(created.ok, true);
    const previewPort = Number(new URL(created.previewUrl).port);

    const inst = createMockBrowserInstance();
    const cdpCalls = [];
    inst.sendCdp = async (method, params) => {
      cdpCalls.push({ method, params });
      return {};
    };
    const lockEntry = {
      browserContextId: 'ctx-locked-1',
      tabId: 'tab-locked-1',
      sessionId: 'sess-locked-1',
      allowedOrigin: new URL(created.previewUrl).origin,
      localSessionId: created.sessionId,
      detaching: false,
    };
    inst.tabs.set('tab-locked-1', { tabId: 'tab-locked-1', sessionId: 'sess-locked-1', browserContextId: 'ctx-locked-1', url: created.previewUrl });
    inst.sessions.set('sess-locked-1', { sessionId: 'sess-locked-1', targetId: 'tab-locked-1', type: 'page', browserContextId: 'ctx-locked-1' });
    inst.lockedTabs.set('tab-locked-1', lockEntry);
    inst.lockedContexts.set('ctx-locked-1', lockEntry);
    inst.closedShadowEvents.set('sess-locked-1', '__cgui_csh_test');

    await inst._handleEvent('Target.detachedFromTarget', { sessionId: 'sess-locked-1' }, null);
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(inst.closedShadowEvents.has('sess-locked-1'), false, 'detachedFromTarget 必须同步删除 closedShadowEvents');
    assert.equal(inst.lockedTabs.has('tab-locked-1'), false, '_handleTabDestroyed 必须清理 lockedTabs');
    assert.equal(inst.lockedContexts.has('ctx-locked-1'), false, '_handleTabDestroyed 必须清理 lockedContexts');
    assert.ok(
      cdpCalls.some((c) => c.method === 'Target.disposeBrowserContext' && c.params?.browserContextId === 'ctx-locked-1'),
      '_handleTabDestroyed 必须调用 Target.disposeBrowserContext 释放独立上下文',
    );
    assert.equal(getActiveLocalFilePreviewPorts().includes(previewPort), false, '_handleTabDestroyed 必须关闭对应本地静态预览端口');
  });
});

await check('12. [M4] shared_worker Target 挂载 Fetch.enable 且 LOCK_CAGE_FREEZE_SCRIPT 不可配置冻结 SharedWorker', async () => {
  const inst = createMockBrowserInstance();
  const cdpCalls = [];
  inst.sendCdp = async (method, params, sessionId) => {
    cdpCalls.push({ method, params, sessionId });
    return {};
  };
  await inst._setupAttachedSession('sess-sw-1', {
    targetId: 'target-sw-1',
    type: 'shared_worker',
    url: 'http://127.0.0.1:8080/sw.js',
  }, true);

  assert.ok(
    cdpCalls.some((c) => c.method === 'Fetch.enable' && c.sessionId === 'sess-sw-1'),
    'shared_worker Target 必须启用 Fetch.enable 拦截',
  );
  assert.ok(
    cdpCalls.some((c) => c.method === 'Runtime.runIfWaitingForDebugger' && c.sessionId === 'sess-sw-1'),
    'waitingForDebugger 的 shared_worker 必须释放暂停',
  );

  // 在隔离 VM 上下文执行 LOCK_CAGE_FREEZE_SCRIPT，核验 SharedWorker 被不可配置冻结为 undefined
  const win = {
    RTCPeerConnection: function FakeRTC() {},
    SharedWorker: function FakeSW() {},
    open: () => ({}),
  };
  const nav = { serviceWorker: { register: () => {} } };
  vm.runInNewContext(LOCK_CAGE_FREEZE_SCRIPT, { window: win, navigator: nav });
  assert.equal(win.SharedWorker, undefined, 'SharedWorker 必须被冻结为 undefined');
  const desc = Object.getOwnPropertyDescriptor(win, 'SharedWorker');
  assert.equal(desc?.configurable, false, 'SharedWorker 描述符必须不可配置');
  assert.equal(desc?.writable, false, 'SharedWorker 描述符必须不可写');
  assert.equal(nav.serviceWorker, undefined, 'navigator.serviceWorker 必须被冻结为 undefined');
});

await check('13. [S1-① & S1-②] 并发创建 6 个本地预览会话严格 <=4 且外链中间目录软链统一返 403', async () => {
  await withIsolatedRegisteredWorkspace(async ({ wsReal }) => {
    const htmlPath = path.join(wsReal, 'index.html');
    fs.writeFileSync(htmlPath, '<!doctype html><html><body>OK</body></html>', 'utf8');

    // S1-①: 并发创建 6 个会话，最终活跃池严格 <= 4
    const results = await Promise.all(
      Array.from({ length: 6 }, () => createLocalFilePreviewSession({ filePath: htmlPath, workspaceRoot: wsReal })),
    );
    assert.equal(results.every((r) => r.ok), true, '6 个合法并发请求均应成功完成');
    const activePorts = getActiveLocalFilePreviewPorts();
    assert.ok(activePorts.length <= 4, `并发创建 6 会话后活跃池不得超过 4，实测 ${activePorts.length}`);

    // S1-②: 外链中间目录软链（指向工作区外部）无论访问存在文件还是不存在文件一律 403，消除 403/404 存在性差异
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r347-outside-'));
    const linkDir = path.join(wsReal, 'escaped-dir');
    try {
      fs.writeFileSync(path.join(outsideDir, 'exists.js'), 'console.log(1);', 'utf8');
      fs.symlinkSync(outsideDir, linkDir);
      const latest = results[results.length - 1];
      const baseDirUrl = latest.previewUrl.slice(0, latest.previewUrl.lastIndexOf('/') + 1);

      const resExist = await httpGetRaw(`${baseDirUrl}escaped-dir/exists.js`);
      const resMissing = await httpGetRaw(`${baseDirUrl}escaped-dir/does-not-exist.js`);
      assert.equal(resExist.status, 403, `外链软链子目录存在文件应返 403，实得 ${resExist.status}`);
      assert.equal(resMissing.status, 403, `外链软链子目录不存在文件也必须返 403 消存在性差异，实得 ${resMissing.status}`);
    } finally {
      try { fs.unlinkSync(linkDir); } catch { /* ignore */ }
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

await check('14. [S2-②] readBlockSnippet 排除内嵌评论卡 UI 与触发按钮文案', () => {
  // 场景 A：支持 cloneNode + querySelectorAll 的标准 DOM 节点
  let removedCount = 0;
  const fakeDom = {
    cloneNode() {
      let text = '正文第一段核心说明';
      const uiCard = {
        remove() { removedCount += 1; },
      };
      return {
        querySelectorAll(sel) {
          assert.ok(sel.includes('data-inline-comment-ui="1"'));
          return [uiCard];
        },
        get textContent() { return removedCount > 0 ? text : `${text} 取消 添加评论`; },
      };
    },
  };
  assert.equal(readBlockSnippet(fakeDom), '正文第一段核心说明');
  assert.equal(removedCount, 1);

  // 场景 B：遍历 childNodes 路径，过滤 data-inline-comment-ui="1" 与 md-block-comment-btn
  const fakeTree = {
    nodeType: 1,
    childNodes: [
      { nodeType: 3, textContent: '列表项原始正文' },
      {
        nodeType: 1,
        getAttribute: (k) => (k === 'data-testid' ? 'md-block-comment-btn' : null),
        textContent: '+',
      },
      {
        nodeType: 1,
        getAttribute: (k) => (k === 'data-inline-comment-ui' ? '1' : null),
        childNodes: [{ nodeType: 3, textContent: '列表项 取消 添加评论' }],
      },
    ],
  };
  assert.equal(readBlockSnippet(fakeTree), '列表项原始正文');
});

await check('15. [R3 重要 #1] B03 5 级单层 Esc 退场链：气泡与芯片浮层并存零死锁零穿透（双注册顺序全验证）', () => {
  for (const order of ['canvas-first', 'popover-first']) {
    const state = {
      modal: false,
      pendingText: false,
      activeBubble: true,
      chipPopover: true,
      activeTool: true,
      toolbarOpen: true,
      outerPanelEscHit: 0,
    };

    const runCanvasListener = (ev) => {
      if (ev.key !== 'Escape' || ev.isComposing) return;
      const action = resolveCanvasEscAction({
        hasModalDialog: state.modal,
        hasPendingText: state.pendingText,
        hasActiveBubble: state.activeBubble,
        hasChipPopover: state.chipPopover,
        hasActiveTool: state.activeTool,
        toolbarOpen: state.toolbarOpen,
      });
      if (!action) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (action === 'close-text') state.pendingText = false;
      else if (action === 'close-bubble') state.activeBubble = false;
      else if (action === 'deactivate-tool') state.activeTool = false;
      else if (action === 'close-toolbar') state.toolbarOpen = false;
    };

    const runPopoverListener = (ev) => {
      if (ev.key !== 'Escape' || ev.isComposing) return;
      const ok = shouldChipPopoverHandleEsc({
        hasModalDialog: state.modal,
        hasCanvasBubbleOrText: state.pendingText || state.activeBubble,
        hasActiveChip: state.chipPopover,
      });
      if (!ok) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      state.chipPopover = false;
    };

    const dispatchEsc = ({ isComposing = false } = {}) => {
      const ev = {
        key: 'Escape',
        isComposing,
        defaultPrevented: false,
        stopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopImmediatePropagation() { this.stopped = true; },
      };
      const chain = order === 'canvas-first'
        ? [runCanvasListener, runPopoverListener]
        : [runPopoverListener, runCanvasListener];
      for (const fn of chain) {
        fn(ev);
        if (ev.stopped) break;
      }
      if (!ev.stopped && !isComposing) state.outerPanelEscHit += 1;
      return ev;
    };

    // 级别 1：组字态 Esc 绝不关闭任何浮层
    dispatchEsc({ isComposing: true });
    assert.equal(state.activeBubble, true, `${order}: 组字态不应关闭气泡`);
    assert.equal(state.chipPopover, true, `${order}: 组字态不应关闭芯片浮层`);

    // 级别 2：第 1 次非组字 Esc 仅关闭画布气泡，芯片浮层与工具保持打开且不穿透
    const e1 = dispatchEsc();
    assert.equal(e1.stopped, true, `${order}: 第 1 次 Esc 必须阻断穿透`);
    assert.equal(state.activeBubble, false, `${order}: 第 1 次 Esc 应仅关画布气泡`);
    assert.equal(state.chipPopover, true, `${order}: 第 1 次 Esc 芯片浮层须保持打开`);
    assert.equal(state.activeTool, true, `${order}: 第 1 次 Esc 画布工具须保持激活`);

    // 级别 3：第 2 次 Esc 仅关闭芯片浮层，画布工具保持激活且不穿透
    const e2 = dispatchEsc();
    assert.equal(e2.stopped, true, `${order}: 第 2 次 Esc 必须阻断穿透`);
    assert.equal(state.chipPopover, false, `${order}: 第 2 次 Esc 应仅关芯片浮层`);
    assert.equal(state.activeTool, true, `${order}: 第 2 次 Esc 画布工具须保持激活`);

    // 级别 4：第 3 次 Esc 退出画布工具，工具条仍开
    const e3 = dispatchEsc();
    assert.equal(e3.stopped, true, `${order}: 第 3 次 Esc 必须阻断穿透`);
    assert.equal(state.activeTool, false, `${order}: 第 3 次 Esc 应退出激活工具`);
    assert.equal(state.toolbarOpen, true, `${order}: 第 3 次 Esc 工具条应仍保持打开`);

    // 级别 5：第 4 次 Esc 收起底部悬浮工具条，外层面板零穿透
    const e4 = dispatchEsc();
    assert.equal(e4.stopped, true, `${order}: 第 4 次 Esc 必须阻断穿透`);
    assert.equal(state.toolbarOpen, false, `${order}: 第 4 次 Esc 应收起工具条`);
    assert.equal(state.outerPanelEscHit, 0, `${order}: 4 次单层退场绝不得穿透到外层面板`);
  }
});

await check('16. [R3 重要 #2] Host 3 buildPickerBridgeScript 纯 <svg> 深度净化、防环/超限拒图与 MessageChannel 回传', () => {
  const session = {
    parentOrigin: 'http://127.0.0.1:6750',
    pickerNonce: 'up-nonce-r3',
    controlNonce: 'down-nonce-r3',
  };
  const scriptSrc = buildPickerBridgeScript(session);

  function makeFakeNode(tag, attrs = {}, children = []) {
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      isConnected: true,
      parentElement: null,
      firstChild: null,
      nextSibling: null,
      childNodes: [],
      children: [],
      style: {},
      _attrs: { ...attrs },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
      setAttribute(k, v) { this._attrs[k] = String(v); },
      contains(other) { return other === this; },
      getBoundingClientRect() { return { left: 10, top: 20, right: 170, bottom: 100, width: 160, height: 80 }; },
      querySelectorAll() { return []; },
      attachShadow() { return makeFakeNode('shadow-root'); },
      appendChild(ch) {
        if (this.childNodes.length > 0) this.childNodes[this.childNodes.length - 1].nextSibling = ch;
        else this.firstChild = ch;
        ch.parentElement = this;
        this.childNodes.push(ch);
        if (ch.nodeType === 1) this.children.push(ch);
        return ch;
      },
      removeChild(ch) { return ch; },
    };
    for (const c of children) node.appendChild(c);
    return node;
  }
  function makeTextNode(text) {
    return { nodeType: 3, nodeValue: text, textContent: text, parentElement: null, nextSibling: null };
  }

  const capturedBlobs = [];
  const portMessages = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const portListeners = new Map();
  const fakePng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  const idMap = new Map();
  const docRoot = makeFakeNode('html');
  const bodyEl = makeFakeNode('body');
  docRoot.appendChild(bodyEl);

  // 正常纯 SVG + #shape1 引用
  const goodRect = makeFakeNode('rect', { id: 'shape1', width: '40', height: '40', fill: '#2563eb' });
  const goodUse = makeFakeNode('use', { href: '#shape1' });
  const goodSvg = makeFakeNode('svg', { id: 'good-chart', viewBox: '0 0 160 80' }, [goodRect, goodUse]);
  idMap.set('shape1', goodRect);
  idMap.set('good-chart', goodSvg);

  // 恶意 SVG（含 script / foreignObject / 6 类 SMIL / @import / 外部 image / 非 #id url() / data:image/svg / 互环 use）
  const cycA = makeFakeNode('g', { id: 'cyc-a' }, [makeFakeNode('use', { href: '#cyc-b' })]);
  const cycB = makeFakeNode('g', { id: 'cyc-b' }, [makeFakeNode('use', { href: '#cyc-a' })]);
  idMap.set('cyc-a', cycA);
  idMap.set('cyc-b', cycB);
  const evilSvg = makeFakeNode('svg', { id: 'evil-svg', viewBox: '0 0 160 80' }, [
    makeFakeNode('script', {}, [makeTextNode('alert(1)')]),
    makeFakeNode('foreignObject', {}, [makeFakeNode('div', {}, [makeTextNode('evil')])]),
    makeFakeNode('animate', { attributeName: 'x' }),
    makeFakeNode('animateTransform', { attributeName: 'transform' }),
    makeFakeNode('animateMotion', { path: 'M0,0' }),
    makeFakeNode('animateColor', { attributeName: 'fill' }),
    makeFakeNode('set', { attributeName: 'opacity' }),
    makeFakeNode('discard', {}),
    makeFakeNode('style', {}, [makeTextNode('@import url(https://evil.example/a.css);')]),
    makeFakeNode('image', { href: 'https://evil.example/track.png' }),
    makeFakeNode('feImage', { href: 'data:image/svg+xml;base64,PHN2Zz4=' }),
    makeFakeNode('rect', { width: '20', height: '20', fill: 'url(https://evil.example/grad)', onclick: 'alert(1)' }),
    cycA,
    cycB,
  ]);
  idMap.set('evil-svg', evilSvg);

  // 超 512 KiB 巨型 SVG（真实 UTF-8 字节 > 512 KiB）
  const hugeSvg = makeFakeNode('svg', { id: 'huge-svg', viewBox: '0 0 160 80' }, [
    makeFakeNode('text', {}, [makeTextNode('A'.repeat(520 * 1024))]),
  ]);
  idMap.set('huge-svg', hugeSvg);

  bodyEl.appendChild(goodSvg);
  bodyEl.appendChild(evilSvg);
  bodyEl.appendChild(hugeSvg);

  function addL(map, target, type, fn) {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  }
  function EventTargetCtor() {}
  EventTargetCtor.prototype.addEventListener = function (type, fn) {
    if (this === sandboxDoc) addL(docListeners, this, type, fn);
    else if (this === fakePort) addL(portListeners, this, type, fn);
    else addL(winListeners, this, type, fn);
  };
  EventTargetCtor.prototype.removeEventListener = function () {};
  function EventCtor() {}
  EventCtor.prototype.stopImmediatePropagation = function () {};
  EventCtor.prototype.stopPropagation = function () {};
  EventCtor.prototype.preventDefault = function () {};
  Object.defineProperty(EventCtor.prototype, 'isTrusted', { get() { return true; } });
  function MessageEventCtor() {}
  function MessagePortCtor() {}
  MessagePortCtor.prototype.start = function () {};
  MessagePortCtor.prototype.close = function () {};
  MessagePortCtor.prototype.postMessage = function (m) { portMessages.push(m); };
  function NodeCtor() {}
  NodeCtor.prototype.appendChild = function (ch) { return this.appendChild ? this.appendChild(ch) : ch; };
  NodeCtor.prototype.removeChild = function (ch) { return ch; };
  function ElementCtor() {}
  ElementCtor.prototype.attachShadow = function () { return makeFakeNode('shadow-root'); };
  ElementCtor.prototype.getAttribute = function (k) { return this.getAttribute(k); };
  function DocumentCtor() {}
  DocumentCtor.prototype.createElement = function (tag) {
    if (tag === 'canvas') {
      return {
        width: 0,
        height: 0,
        getContext() { return { drawImage() {} }; },
        toDataURL() { return fakePng; },
      };
    }
    return makeFakeNode(tag);
  };
  DocumentCtor.prototype.getElementById = function (id) { return idMap.get(id) || null; };
  function HistoryCtor() {}
  HistoryCtor.prototype.pushState = function () {};
  HistoryCtor.prototype.replaceState = function () {};

  const fakePort = Object.create(MessagePortCtor.prototype);
  const parentWin = { postMessage() {} };
  const sandboxDoc = Object.assign(Object.create(DocumentCtor.prototype), {
    documentElement: docRoot,
    body: bodyEl,
    currentScript: null,
    activeElement: null,
    querySelectorAll(sel) {
      if (sel.startsWith('#')) {
        const k = sel.slice(1).replace(/\\/g, '');
        return idMap.has(k) ? [idMap.get(k)] : [];
      }
      return [];
    },
    querySelector() { return null; },
    getElementById(id) { return idMap.get(id) || null; },
    createElement: DocumentCtor.prototype.createElement,
  });

  function FakeBlob(parts, opts) {
    this.xml = parts.join('');
    this.type = opts?.type || '';
    capturedBlobs.push(this.xml);
  }
  function FakeImage() {
    this.onload = null;
    this.onerror = null;
  }
  Object.defineProperty(FakeImage.prototype, 'src', {
    set() { if (typeof this.onload === 'function') this.onload(); },
  });

  const sandboxWin = Object.assign(Object.create(EventTargetCtor.prototype), {
    parent: parentWin,
    top: parentWin,
    location: { pathname: '/', search: '', hash: '' },
    innerWidth: 800,
    innerHeight: 600,
    getComputedStyle() { return { getPropertyValue() { return ''; } }; },
    getSelection() { return null; },
    requestAnimationFrame(cb) { cb(); return 1; },
    cancelAnimationFrame() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    Blob: FakeBlob,
    Image: FakeImage,
    URL: { createObjectURL: () => 'blob:mock-svg', revokeObjectURL: () => {} },
    EventTarget: EventTargetCtor,
    Event: EventCtor,
    MessageEvent: MessageEventCtor,
    MessagePort: MessagePortCtor,
    Node: NodeCtor,
    Element: ElementCtor,
    Document: DocumentCtor,
    History: HistoryCtor,
    document: sandboxDoc,
    history: Object.create(HistoryCtor.prototype),
  });
  sandboxWin.window = sandboxWin;

  const ctx = vm.createContext(sandboxWin);
  vm.runInContext(scriptSrc, ctx);

  // 1) 握手移交受控 MessageChannel 私有端口并开启 picker
  const msgListeners = winListeners.get('message') || [];
  assert.ok(msgListeners.length > 0, '桥接脚本须注册握手监听');
  const handshakeEv = Object.assign(Object.create(EventCtor.prototype), {
    source: parentWin,
    origin: session.parentOrigin,
    data: { channel: PREVIEW_CHANNEL, nonce: session.controlNonce, type: 'picker:bind-port' },
    ports: [fakePort],
  });
  msgListeners[0](handshakeEv);
  const ctrlListeners = portListeners.get('message') || [];
  assert.ok(ctrlListeners.length > 0, '握手后须在 controlPort 上挂控制消息监听');
  ctrlListeners[0](Object.assign(Object.create(EventCtor.prototype), {
    data: { channel: PREVIEW_CHANNEL, type: 'picker:set-mode', enabled: true },
  }));

  // 2) 通过受信任点击分别选中 goodSvg、evilSvg、hugeSvg
  const clickListeners = docListeners.get('click') || [];
  assert.ok(clickListeners.length > 0, '须注册捕获态点击选中监听');
  const triggerClick = (targetEl) => {
    for (const fn of clickListeners) {
      fn(Object.assign(Object.create(EventCtor.prototype), {
        target: targetEl,
        clientX: 50,
        clientY: 50,
        composedPath: () => [targetEl],
      }));
    }
  };

  triggerClick(goodRect);
  assert.equal(portMessages.length, 1, '选中合法纯 SVG 后代图形须通过 MessageChannel 回传 picker:svg-crop');
  assert.equal(portMessages[0].channel, PREVIEW_CHANNEL);
  assert.equal(portMessages[0].type, 'picker:svg-crop');
  const sanitized = sanitizePickerSvgCrop(portMessages[0]);
  assert.ok(sanitized && sanitized.selector === '#shape1' && sanitized.dataUrl === fakePng, 'sanitizePickerSvgCrop 必须放行合法裁图');

  const blobsBeforeEvil = capturedBlobs.length;
  triggerClick(evilSvg);
  assert.equal(capturedBlobs.length, blobsBeforeEvil + 1, '恶意 SVG 净化后产出安全骨架');
  const cleanEvilXml = capturedBlobs[blobsBeforeEvil];
  assert.equal(/<script|<foreignobject|<animate|<set\b|<discard|@import|evil\.example|data:image\/svg|onclick/i.test(cleanEvilXml), false, `净化后 XML 不得含任何脚本/SMIL/外链/事件，实测: ${cleanEvilXml}`);
  assert.equal(/<use\b/i.test(cleanEvilXml), false, '互环 <use> 必须被阻断剥离');

  const blobsBeforeHuge = capturedBlobs.length;
  const msgsBeforeHuge = portMessages.length;
  triggerClick(hugeSvg);
  assert.equal(capturedBlobs.length, blobsBeforeHuge, '超 512 KiB 巨型 SVG 必须直接拒图不创建 Blob');
  assert.equal(portMessages.length, msgsBeforeHuge, '超 512 KiB 巨型 SVG 严禁回传 picker:svg-crop');
});

await check('17. [R3 重要 #3 & 建议 #3] local-file-preview 软链解引用二次复检敏感目录/高危凭据/24项白名单与常量时间令牌比对', async () => {
  await withIsolatedRegisteredWorkspace(async ({ wsReal }) => {
    const htmlPath = path.join(wsReal, 'index.html');
    fs.writeFileSync(htmlPath, '<!doctype html><html><body>Hi</body></html>', 'utf8');
    fs.writeFileSync(path.join(wsReal, '.env'), 'SECRET=1234', 'utf8');
    fs.writeFileSync(path.join(wsReal, 'credentials.json'), '{"secret":"abc"}', 'utf8');
    fs.writeFileSync(path.join(wsReal, 'secret.txt'), 'plain secret', 'utf8');
    fs.writeFileSync(path.join(wsReal, 'real.css'), 'body{color:#111}', 'utf8');
    fs.mkdirSync(path.join(wsReal, '.git'), { recursive: true });
    fs.writeFileSync(path.join(wsReal, '.git', 'config'), '[core]\n', 'utf8');
    fs.writeFileSync(path.join(wsReal, '.git', 'HEAD.json'), '{"ref":"main"}', 'utf8');

    // 同目录各类绕过软链 + 1 条合法白名单软链
    fs.symlinkSync(path.join(wsReal, '.env'), path.join(wsReal, 'safe.json'));
    fs.symlinkSync(path.join(wsReal, 'credentials.json'), path.join(wsReal, 'demo.json'));
    fs.symlinkSync(path.join(wsReal, '.git', 'config'), path.join(wsReal, 'a.js'));
    fs.symlinkSync(path.join(wsReal, '.git'), path.join(wsReal, 'assets'));
    fs.symlinkSync(path.join(wsReal, 'secret.txt'), path.join(wsReal, 'safe-txt.json'));
    fs.symlinkSync(path.join(wsReal, 'real.css'), path.join(wsReal, 'alias.css'));

    const created = await createLocalFilePreviewSession({ filePath: htmlPath, workspaceRoot: wsReal });
    assert.equal(created.ok, true);
    const baseDirUrl = created.previewUrl.slice(0, created.previewUrl.lastIndexOf('/') + 1);

    for (const rel of ['safe.json', 'demo.json', 'a.js', 'assets/config', 'assets/HEAD.json', 'safe-txt.json']) {
      const resp = await httpGetRaw(`${baseDirUrl}${rel}`);
      assert.equal(resp.status, 403, `目录内越权/敏感/非白名单软链 ${rel} 必须返 403，实得 ${resp.status}`);
    }

    // 合法同目录白名单软链仍正常放行并按真实扩展名输出 MIME
    const okResp = await httpGetRaw(`${baseDirUrl}alias.css`);
    assert.equal(okResp.status, 200);
    assert.ok(String(okResp.headers['content-type'] || '').includes('text/css'));

    // findLocalFilePreviewSessionByUrl 复用常量时间令牌校验：错误 token 必须返回 null，正确 URL 命中
    const wrongUrl = created.previewUrl.replace(/[0-9a-f]{64}/, '0'.repeat(64));
    assert.equal(findLocalFilePreviewSessionByUrl(wrongUrl), null, '错误 64-hex 令牌必须拒绝匹配');
    assert.equal(findLocalFilePreviewSessionByUrl(created.previewUrl)?.sessionId, created.sessionId);
  });
});

await check('18. [R3 重要 #4] CDP 阶段 2 attrs.type 大小写归一与 DOM.getBoxModel 超时强制 Fail-Closed', async () => {
  // 18a) <input type="PASSWORD"> 与 <input type=" Hidden "> 精准识别
  const treeUpper = {
    nodeType: 9,
    children: [
      { nodeType: 1, localName: 'input', backendNodeId: 501, attributes: ['TYPE', 'PASSWORD'] },
      { nodeType: 1, localName: 'input', backendNodeId: 502, attributes: ['type', ' Hidden '] },
      { nodeType: 1, localName: 'input', backendNodeId: 503, attributes: ['type', 'TEXT'] },
    ],
  };
  const scanUpper = collectCdpFallbackSensitiveBoxIds(treeUpper);
  assert.equal(scanUpper.failClosed, false);
  assert.deepEqual(scanUpper.extraBoxIds.sort((a, b) => a - b), [501, 502], '大小写混合 PASSWORD / Hidden 均须命中敏感');

  // 18b) DOM.getBoxModel 抛超时错 → 必须触发 Fail-Closed 且不进入阶段 3 截帧
  const instTimeout = createMockBrowserInstance();
  instTimeout.tabs.set('t1', { tabId: 't1', sessionId: 's1', title: 'T', url: 'http://localhost:3000/' });
  instTimeout.sessions.set('s1', { sessionId: 's1', targetId: 't1', type: 'page', domEnabled: true });
  let shotOnTimeout = false;
  instTimeout.sendCdp = async (method) => {
    if (method === 'Runtime.evaluate') return { result: { value: { failClosed: false, totalNodes: 5, candCount: 1, layoutRects: [] } } };
    if (method === 'DOM.getDocument') return { root: treeUpper };
    if (method === 'DOM.getBoxModel') throw new Error('CDP timeout after 300ms');
    if (method === 'Page.captureScreenshot') { shotOnTimeout = true; return { data: '' }; }
    return {};
  };
  const resTimeout = await instTimeout._captureAnnotatedBaseImpl('t1', { dpr: 1 });
  assert.equal(resTimeout.failClosedAll, true, 'DOM.getBoxModel 超时必须强制 failClosedAll=true');
  assert.equal(shotOnTimeout, false, 'DOM.getBoxModel 超时严禁继续进入阶段 3 截帧');

  // 18c) DOM.getBoxModel 抛 "Could not compute box model" → 安全跳过隐藏节点并正常完成截帧
  const instNoBox = createMockBrowserInstance();
  instNoBox.tabs.set('t2', { tabId: 't2', sessionId: 's2', title: 'T', url: 'http://localhost:3000/' });
  instNoBox.sessions.set('s2', { sessionId: 's2', targetId: 't2', type: 'page', domEnabled: true });
  // 最小合法 JPEG（SOI + SOF0 1x1 + EOI）
  const minimalJpegB64 = Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]).toString('base64');
  instNoBox.sendCdp = async (method) => {
    if (method === 'Runtime.evaluate') return { result: { value: { failClosed: false, totalNodes: 5, candCount: 1, layoutRects: [] } } };
    if (method === 'DOM.getDocument') return { root: treeUpper };
    if (method === 'DOM.getBoxModel') throw new Error('Could not compute box model.');
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, scale: 1, offsetX: 0, offsetY: 0 } };
    if (method === 'Page.captureScreenshot') return { data: minimalJpegB64 };
    return {};
  };
  const resNoBox = await instNoBox._captureAnnotatedBaseImpl('t2', { dpr: 1 });
  assert.equal(resNoBox.failClosedAll, false, '无渲染盒协议错误应安全跳过并允许正常截帧');
});

await check('19. [R4 重要 #1 & 建议 #1] 建连入口拦截 .claude/.git 隐藏目录与软链，静态服前置拦截 .git./missing.js', async () => {
  await withIsolatedRegisteredWorkspace(async ({ wsReal }) => {
    fs.mkdirSync(path.join(wsReal, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(wsReal, '.git'), { recursive: true });
    const claudeHtml = path.join(wsReal, '.claude', 'preview.html');
    const gitHtml = path.join(wsReal, '.git', 'a.html');
    const okHtml = path.join(wsReal, 'ok.html');
    const linkToClaude = path.join(wsReal, 'sneaky-link.html');
    fs.writeFileSync(claudeHtml, '<!doctype html><html><body>secret</body></html>', 'utf8');
    fs.writeFileSync(gitHtml, '<!doctype html><html><body>git</body></html>', 'utf8');
    fs.writeFileSync(okHtml, '<!doctype html><html><body>ok</body></html>', 'utf8');
    fs.symlinkSync(claudeHtml, linkToClaude);

    for (const [label, targetPath] of [
      ['.claude/preview.html', claudeHtml],
      ['.git/a.html', gitHtml],
      ['软链指向 .claude/preview.html', linkToClaude],
    ]) {
      const res = await createLocalFilePreviewSession({ filePath: targetPath, workspaceRoot: wsReal });
      assert.equal(res.ok, false, `${label} 必须拒绝建连`);
      assert.equal(res.status, 403, `${label} 必须返 403，实得 ${res.status}`);
      assert.equal(res.code, 'FILE_READ_FORBIDDEN', `${label} code 须为 FILE_READ_FORBIDDEN`);
    }

    // 合法 HTML 建连后，请求 .git./missing.js（Windows 尾点变体）须在逻辑前置直接返 403
    const okSess = await createLocalFilePreviewSession({ filePath: okHtml, workspaceRoot: wsReal });
    assert.equal(okSess.ok, true);
    const baseDirUrl = okSess.previewUrl.slice(0, okSess.previewUrl.lastIndexOf('/') + 1);
    const dotGitRes = await httpGetRaw(`${baseDirUrl}.git./missing.js`);
    assert.equal(dotGitRes.status, 403, `.git./missing.js 必须前置返 403 消除存在性差异，实得 ${dotGitRes.status}`);
    const spaceSshRes = await httpGetRaw(`${baseDirUrl}.ssh%20/missing.js`);
    assert.equal(spaceSshRes.status, 403, `.ssh /missing.js 必须前置返 403，实得 ${spaceSshRes.status}`);
  });
});

await check('20. [R4 重要 #2] Host 3 与 Host 4 SVG 净化全面防绕过（33次url/混合引号/CSS反斜杠/外部同名ID遮蔽/双href/超512KiB属性值）', () => {
  const fakePng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  function makeSvgTestEnv() {
    function makeNode(tag, attrs = {}, children = []) {
      const node = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        isConnected: true,
        parentElement: null,
        parentNode: null,
        firstChild: null,
        nextSibling: null,
        childNodes: [],
        children: [],
        style: {},
        clientWidth: 160,
        clientHeight: 80,
        _attrs: { ...attrs },
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
        getAttributeNames() { return Object.keys(this._attrs); },
        setAttribute(k, v) { this._attrs[k] = String(v); },
        contains(o) { return o === this; },
        getBoundingClientRect() { return { left: 10, top: 20, right: 170, bottom: 100, width: 160, height: 80 }; },
        querySelectorAll() { return []; },
        attachShadow() { return makeNode('shadow-root'); },
        appendChild(ch) {
          if (this.childNodes.length > 0) this.childNodes[this.childNodes.length - 1].nextSibling = ch;
          else this.firstChild = ch;
          ch.parentElement = this;
          ch.parentNode = this;
          this.childNodes.push(ch);
          if (ch.nodeType === 1) this.children.push(ch);
          return ch;
        },
        removeChild(ch) { return ch; },
      };
      for (const c of children) node.appendChild(c);
      return node;
    }
    const makeText = (t) => ({ nodeType: 3, nodeValue: t, textContent: t, parentElement: null, parentNode: null, nextSibling: null });

    const docRoot = makeNode('html');
    const bodyEl = makeNode('body');
    docRoot.appendChild(bodyEl);

    // 外部同名 <div id="bomb"> 企图遮蔽 <svg> 内部自环 <g id="bomb">
    const decoyDiv = makeNode('div', { id: 'bomb' }, [makeText('decoy')]);
    bodyEl.appendChild(decoyDiv);

    // 绕过合集 SVG：33 个 url(#a) + 第 33+1 外链、混合引号 url("https://evil/a'b")、CSS 反斜杠 \75 rl / @\69 mport、双属性 use、外部同名 ID 遮蔽的自环 use
    const thirtyThreeUrls = `${'url(#a) '.repeat(33)}url(https://evil.example/34)`;
    const bombGroup = makeNode('g', { id: 'bomb' }, [makeNode('use', { href: '#bomb' })]);
    const okRect = makeNode('rect', { id: 'ok', width: '10', height: '10', fill: '#111' });
    const bypassSvg = makeNode('svg', { id: 'bypass-svg', viewBox: '0 0 160 80' }, [
      okRect,
      bombGroup,
      makeNode('use', { href: '#bomb' }),
      makeNode('use', { href: '#ok', 'xlink:href': 'https://evil.example/x.svg#a' }),
      makeNode('rect', { width: '10', height: '10', fill: thirtyThreeUrls }),
      makeNode('rect', { width: '10', height: '10', fill: 'url("https://evil.example/a\'b")' }),
      makeNode('rect', { width: '10', height: '10', style: 'fill:\\75 rl(https://evil.example/esc)' }),
      makeNode('style', {}, [makeText('@\\69 mport url(https://evil.example/css); rect{fill:\\75 rl(https://evil.example/s)}')]),
    ]);
    bodyEl.appendChild(bypassSvg);

    // 超 512 KiB 属性值（单靠属性超过 512 KiB UTF-8 字节）
    const hugeAttrSvg = makeNode('svg', { id: 'huge-attr-svg', viewBox: '0 0 160 80' }, [
      makeNode('path', { d: `M0 0 ${'L1 1 '.repeat(110000)}` }),
    ]);
    bodyEl.appendChild(hugeAttrSvg);

    const idMap = new Map([
      ['bomb', decoyDiv], // 模拟 document.getElementById('bomb') 命中外部无害 <div>！
      ['ok', okRect],
      ['bypass-svg', bypassSvg],
      ['huge-attr-svg', hugeAttrSvg],
    ]);

    return { docRoot, bodyEl, bypassSvg, hugeAttrSvg, idMap, makeNode };
  }

  // 20a) 验证 Host 3 (web-preview-proxy.js buildPickerBridgeScript)
  {
    const env = makeSvgTestEnv();
    const capturedBlobs = [];
    const winL = new Map();
    const docL = new Map();
    const portL = new Map();
    const addL = (m, t, fn) => { if (!m.has(t)) m.set(t, []); m.get(t).push(fn); };

    function EventTargetCtor() {}
    EventTargetCtor.prototype.addEventListener = function (t, fn) {
      if (this === sandboxDoc) addL(docL, t, fn);
      else if (this === fakePort) addL(portL, t, fn);
      else addL(winL, t, fn);
    };
    EventTargetCtor.prototype.removeEventListener = function () {};
    function EventCtor() {}
    EventCtor.prototype.stopImmediatePropagation = function () {};
    EventCtor.prototype.stopPropagation = function () {};
    EventCtor.prototype.preventDefault = function () {};
    Object.defineProperty(EventCtor.prototype, 'isTrusted', { get() { return true; } });
    function MessageEventCtor() {}
    function MessagePortCtor() {}
    MessagePortCtor.prototype.start = function () {};
    MessagePortCtor.prototype.close = function () {};
    MessagePortCtor.prototype.postMessage = function () {};
    function NodeCtor() {}
    NodeCtor.prototype.appendChild = function (c) { return this.appendChild ? this.appendChild(c) : c; };
    NodeCtor.prototype.removeChild = function (c) { return c; };
    function ElementCtor() {}
    ElementCtor.prototype.attachShadow = function () { return env.makeNode('shadow-root'); };
    ElementCtor.prototype.getAttribute = function (k) { return this.getAttribute(k); };
    ElementCtor.prototype.getAttributeNames = function () { return this.getAttributeNames(); };
    function DocumentCtor() {}
    DocumentCtor.prototype.createElement = function (tag) {
      if (tag === 'canvas') return { width: 0, height: 0, getContext: () => ({ drawImage() {} }), toDataURL: () => fakePng };
      return env.makeNode(tag);
    };
    DocumentCtor.prototype.getElementById = function (id) { return env.idMap.get(id) || null; };
    function HistoryCtor() {}
    HistoryCtor.prototype.pushState = function () {};
    HistoryCtor.prototype.replaceState = function () {};

    const fakePort = Object.create(MessagePortCtor.prototype);
    const parentWin = { postMessage() {} };
    const sandboxDoc = Object.assign(Object.create(DocumentCtor.prototype), {
      documentElement: env.docRoot,
      body: env.bodyEl,
      currentScript: null,
      activeElement: null,
      querySelectorAll(sel) {
        const k = sel.startsWith('#') ? sel.slice(1).replace(/\\/g, '') : '';
        return env.idMap.has(k) ? [env.idMap.get(k)] : [];
      },
      querySelector: () => null,
      getElementById: (id) => env.idMap.get(id) || null,
      createElement: DocumentCtor.prototype.createElement,
    });
    function FakeBlob(parts) { capturedBlobs.push(parts.join('')); }
    function FakeImage() { this.onload = null; }
    Object.defineProperty(FakeImage.prototype, 'src', { set() { this.onload?.(); } });

    const sandboxWin = Object.assign(Object.create(EventTargetCtor.prototype), {
      parent: parentWin,
      top: parentWin,
      location: { pathname: '/', search: '', hash: '' },
      innerWidth: 800,
      innerHeight: 600,
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      getSelection: () => null,
      requestAnimationFrame: (cb) => { cb(); return 1; },
      cancelAnimationFrame() {},
      setTimeout: () => 1,
      clearTimeout() {},
      Blob: FakeBlob,
      Image: FakeImage,
      URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
      EventTarget: EventTargetCtor,
      Event: EventCtor,
      MessageEvent: MessageEventCtor,
      MessagePort: MessagePortCtor,
      Node: NodeCtor,
      Element: ElementCtor,
      Document: DocumentCtor,
      History: HistoryCtor,
      document: sandboxDoc,
      history: Object.create(HistoryCtor.prototype),
    });
    sandboxWin.window = sandboxWin;
    const src3 = buildPickerBridgeScript({ parentOrigin: 'http://127.0.0.1:6750', pickerNonce: 'u', controlNonce: 'd' });
    vm.runInContext(src3, vm.createContext(sandboxWin));

    winL.get('message')[0](Object.assign(Object.create(EventCtor.prototype), {
      source: parentWin,
      origin: 'http://127.0.0.1:6750',
      data: { channel: PREVIEW_CHANNEL, nonce: 'd', type: 'picker:bind-port' },
      ports: [fakePort],
    }));
    portL.get('message')[0](Object.assign(Object.create(EventCtor.prototype), {
      data: { channel: PREVIEW_CHANNEL, type: 'picker:set-mode', enabled: true },
    }));

    const clickHost3 = (el) => {
      for (const fn of (docL.get('click') || [])) {
        fn(Object.assign(Object.create(EventCtor.prototype), { target: el, clientX: 50, clientY: 50, composedPath: () => [el] }));
      }
    };
    clickHost3(env.bypassSvg);
    assert.equal(capturedBlobs.length, 1, 'Host 3 应净化产出安全 SVG');
    const xml3 = capturedBlobs[0];
    assert.equal(/evil\.example|xlink:href|\\75|\\69|<use\b|<style\b/i.test(xml3), false, `Host 3 净化结果不得残留任何绕过向量，实测: ${xml3}`);

    clickHost3(env.hugeAttrSvg);
    assert.equal(capturedBlobs.length, 1, 'Host 3 超 512 KiB 属性值必须直接拒图');
  }

  // 20b) 验证 Host 4 (htmlPreviewBridge.js buildLocalHtmlPickerScript)
  {
    const env = makeSvgTestEnv();
    const capturedBlobs = [];
    const winL = new Map();
    const docL = new Map();
    const portMessages = [];
    let port2Handler = null;
    const addL = (m, t, fn) => { if (!m.has(t)) m.set(t, []); m.get(t).push(fn); };

    function EventTargetCtor() {}
    EventTargetCtor.prototype.addEventListener = function (t, fn) {
      if (this === sandboxDoc) addL(docL, t, fn);
      else if (this && this._isPort2) port2Handler = fn;
      else addL(winL, t, fn);
    };
    EventTargetCtor.prototype.removeEventListener = function () {};
    function EventCtor() {
      Object.defineProperty(this, 'isTrusted', { value: true, configurable: false, enumerable: true });
    }
    EventCtor.prototype.stopImmediatePropagation = function () {};
    EventCtor.prototype.stopPropagation = function () {};
    EventCtor.prototype.preventDefault = function () {};
    Object.defineProperty(EventCtor.prototype, 'target', { get() { return this._target; } });
    function MouseEventCtor() {}
    Object.defineProperty(MouseEventCtor.prototype, 'clientX', { get() { return 50; } });
    Object.defineProperty(MouseEventCtor.prototype, 'clientY', { get() { return 50; } });
    function KeyboardEventCtor() {}
    Object.defineProperty(KeyboardEventCtor.prototype, 'key', { get() { return ''; } });
    function MessageEventCtor() {}
    Object.defineProperty(MessageEventCtor.prototype, 'data', { get() { return this._data; } });
    function MessagePortCtor() {}
    MessagePortCtor.prototype.start = function () {};
    MessagePortCtor.prototype.close = function () {};
    MessagePortCtor.prototype.postMessage = function (m) { portMessages.push(m); };
    function MessageChannelCtor() {
      this.port1 = Object.assign(Object.create(MessagePortCtor.prototype), { _isPort1: true });
      this.port2 = Object.assign(Object.create(MessagePortCtor.prototype), { _isPort2: true });
    }
    function NodeCtor() {}
    NodeCtor.prototype.removeChild = function (c) { return c; };
    for (const prop of ['nodeType', 'nodeValue', 'firstChild', 'nextSibling', 'parentNode', 'parentElement', 'isConnected']) {
      Object.defineProperty(NodeCtor.prototype, prop, { get() { return this[`_${prop}`]; }, set(v) { this[`_${prop}`] = v; } });
    }
    function ElementCtor() {}
    ElementCtor.prototype = Object.create(NodeCtor.prototype);
    ElementCtor.prototype.getAttribute = function (k) { return Object.prototype.hasOwnProperty.call(this._attrs || {}, k) ? this._attrs[k] : null; };
    ElementCtor.prototype.getAttributeNames = function () { return Object.keys(this._attrs || {}); };
    ElementCtor.prototype.getBoundingClientRect = function () { return { left: 10, top: 20, right: 170, bottom: 100, width: 160, height: 80 }; };
    ElementCtor.prototype.querySelectorAll = function () { const a = []; a.item = () => null; return a; };
    Object.defineProperty(ElementCtor.prototype, 'tagName', { get() { return this._tagName; }, set(v) { this._tagName = v; } });
    function NodeListCtor() {}
    NodeListCtor.prototype.item = function (i) { return this[i] || null; };
    Object.defineProperty(NodeListCtor.prototype, 'length', { get() { return this.length; } });
    function HTMLInputCtor() {}
    function HTMLTextareaCtor() {}
    function DocumentCtor() {}
    DocumentCtor.prototype.elementFromPoint = () => null;
    DocumentCtor.prototype.querySelector = function (sel) {
      const k = sel.startsWith('#') ? sel.slice(1).replace(/\\/g, '') : '';
      return env.idMap.get(k) || null;
    };
    DocumentCtor.prototype.querySelectorAll = function (sel) {
      const k = sel.startsWith('#') ? sel.slice(1).replace(/\\/g, '') : '';
      const arr = env.idMap.has(k) ? [env.idMap.get(k)] : [];
      arr.item = (i) => arr[i] || null;
      return arr;
    };
    DocumentCtor.prototype.getElementById = function (id) { return env.idMap.get(id) || null; };
    DocumentCtor.prototype.createElement = function (tag) {
      if (tag === 'canvas') return { width: 0, height: 0, getContext: () => ({ drawImage() {} }), toDataURL: () => fakePng };
      return env.makeNode(tag);
    };
    for (const prop of ['documentElement', 'body', 'currentScript']) {
      Object.defineProperty(DocumentCtor.prototype, prop, { get() { return this[`_${prop}`]; }, set(v) { this[`_${prop}`] = v; } });
    }

    // 为 env 树上的所有节点挂上 _nodeType/_tagName 等私有背字段以配合原型 getter 读取
    const hydrateNode = (n) => {
      if (!n) return;
      n._nodeType = n.nodeType;
      n._nodeValue = n.nodeValue;
      n._firstChild = n.firstChild;
      n._nextSibling = n.nextSibling;
      n._parentNode = n.parentNode;
      n._parentElement = n.parentElement;
      n._isConnected = n.isConnected !== false;
      n._tagName = n.tagName;
      if (Array.isArray(n.childNodes)) {
        for (const c of n.childNodes) hydrateNode(c);
      }
    };
    hydrateNode(env.docRoot);

    const parentWin = { postMessage() {} };
    const sandboxDoc = Object.assign(Object.create(DocumentCtor.prototype), {
      _documentElement: env.docRoot,
      _body: env.bodyEl,
      _currentScript: null,
    });
    function FakeBlob(parts) { capturedBlobs.push(parts.join('')); }
    function FakeImage() { this.onload = null; }
    Object.defineProperty(FakeImage.prototype, 'src', { set() { this.onload?.(); } });

    const sandboxWin = Object.assign(Object.create(EventTargetCtor.prototype), {
      parent: parentWin,
      top: parentWin,
      innerWidth: 800,
      innerHeight: 600,
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      requestAnimationFrame: (cb) => { cb(); return 1; },
      cancelAnimationFrame() {},
      Blob: FakeBlob,
      Image: FakeImage,
      URL: { createObjectURL: () => 'blob:mock4', revokeObjectURL: () => {} },
      EventTarget: EventTargetCtor,
      Event: EventCtor,
      MouseEvent: MouseEventCtor,
      KeyboardEvent: KeyboardEventCtor,
      MessageEvent: MessageEventCtor,
      MessagePort: MessagePortCtor,
      MessageChannel: MessageChannelCtor,
      Node: NodeCtor,
      Element: ElementCtor,
      NodeList: NodeListCtor,
      HTMLInputElement: HTMLInputCtor,
      HTMLTextAreaElement: HTMLTextareaCtor,
      Document: DocumentCtor,
      document: sandboxDoc,
    });
    sandboxWin.window = sandboxWin;

    const rawScript4 = buildLocalHtmlPickerScript({ upNonce: 'u4', downNonce: 'd4' })
      .replace(/^<script>/, '')
      .replace(/<\/script>$/, '');
    vm.runInContext(rawScript4, vm.createContext(sandboxWin));
    assert.equal(typeof port2Handler, 'function', 'Host 4 沙箱脚本须在 port2 注册下行监听');

    // 打开 picker 模式
    port2Handler(Object.assign(Object.create(MessageEventCtor.prototype), {
      _data: { channel: LOCAL_HTML_PICKER_CHANNEL, nonce: 'd4', type: 'html-picker:set-mode', enabled: true },
    }));

    const clickHost4 = (el) => {
      for (const fn of (winL.get('click') || [])) {
        const ev = new EventCtor();
        ev._target = el;
        fn(ev);
      }
    };
    clickHost4(env.bypassSvg);
    assert.equal(capturedBlobs.length, 1, 'Host 4 应净化产出安全 SVG');
    const xml4 = capturedBlobs[0];
    assert.equal(/evil\.example|xlink:href|\\75|\\69|<use\b|<style\b/i.test(xml4), false, `Host 4 净化结果不得残留任何绕过向量，实测: ${xml4}`);
    assert.ok(portMessages.some((m) => m?.type === 'html-picker:svg-crop'), 'Host 4 净化后合法部分须产出 svg-crop');

    clickHost4(env.hugeAttrSvg);
    assert.equal(capturedBlobs.length, 1, 'Host 4 超 512 KiB 属性值必须直接拒图');
  }
});

await check('21. [R4 重要 #3] 画布异步重合成单调代次校验：连续删卡乱序完成不覆盖最新快照且精确 revoke 旧 objectUrl', async () => {
  const key = 'sess-r4-recompose';
  const groupKey = 'managed-canvas:tab-1';
  clearCanvasRecomposeGen(key);

  let latestSnapshot = {
    itemsSnapshot: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    compositeObjectUrl: 'blob:initial',
  };
  const revokedUrls = [];
  let resolveFirst;
  let resolveSecond;
  let callIdx = 0;

  const mockCompose = (_base, items) => {
    callIdx += 1;
    const seq = callIdx;
    return new Promise((resolve) => {
      if (seq === 1) resolveFirst = () => resolve({ blob: { seq: 1 }, objectUrl: 'blob:stale-gen1', items });
      else resolveSecond = () => resolve({ blob: { seq: 2 }, objectUrl: 'blob:fresh-gen2', items });
    });
  };

  // 第 1 次删卡（剩余 b, c）与第 2 次快速连删（仅剩 c）并发在途
  const p1 = runGuardedCanvasRecompose({
    key,
    groupKey,
    cleanBaseBlob: { fake: true },
    nextItems: [{ id: 'b' }, { id: 'c' }],
    composeFn: mockCompose,
    onApply: (composed) => {
      if (latestSnapshot.compositeObjectUrl) revokedUrls.push(latestSnapshot.compositeObjectUrl);
      latestSnapshot = { itemsSnapshot: composed.items, compositeObjectUrl: composed.objectUrl };
    },
    revokeUrl: (u) => revokedUrls.push(u),
  });
  const p2 = runGuardedCanvasRecompose({
    key,
    groupKey,
    cleanBaseBlob: { fake: true },
    nextItems: [{ id: 'c' }],
    composeFn: mockCompose,
    onApply: (composed) => {
      if (latestSnapshot.compositeObjectUrl) revokedUrls.push(latestSnapshot.compositeObjectUrl);
      latestSnapshot = { itemsSnapshot: composed.items, compositeObjectUrl: composed.objectUrl };
    },
    revokeUrl: (u) => revokedUrls.push(u),
  });

  // 等待两个 composeFn 回调注册完毕，故意让第 2 次先完成、第 1 次后完成（乱序）
  await new Promise((r) => setTimeout(r, 10));
  resolveSecond();
  const r2 = await p2;
  assert.equal(r2.applied, true, '最新第 2 次任务必须正常写入快照');
  assert.equal(latestSnapshot.compositeObjectUrl, 'blob:fresh-gen2');
  assert.deepEqual(latestSnapshot.itemsSnapshot, [{ id: 'c' }]);

  resolveFirst();
  const r1 = await p1;
  assert.equal(r1.applied, false, '晚到的第 1 次旧代次任务必须被丢弃');
  assert.equal(r1.stale, true, '第 1 次任务应标记为 stale');
  assert.equal(latestSnapshot.compositeObjectUrl, 'blob:fresh-gen2', '旧任务绝不得覆盖最新快照');
  assert.deepEqual(latestSnapshot.itemsSnapshot, [{ id: 'c' }], '旧 itemsSnapshot 绝不得产生残影');
  assert.ok(revokedUrls.includes('blob:stale-gen1'), '过时 objectUrl 必须被精确 revokeObjectURL');

  clearCanvasRecomposeGen(key);
});

console.log(`\ncheck-r347-visual-annotations: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
