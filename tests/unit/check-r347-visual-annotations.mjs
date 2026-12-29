#!/usr/bin/env node
// r347 白盒单元测试：覆盖 CGUI_CTX_V1 32 KiB 预算器、Emoji 代理对安全截断、配额优先级、
// 三态编辑往返与 restoredGroupId 防残影、防伪造/ZWSP 守卫、视觉视口坐标 Fail-Closed 及本地 HTML 隔离静态服。
// Run: node tests/unit/check-r347-visual-annotations.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  CONTEXT_CHIP_LIMITS,
  basenameCrossPlatform,
  canSendAnnotatedMessage,
  extractSafeColorSwatch,
  normalizePathForCompare,
  truncateByEscapedUtf8Bytes,
  utf8ByteLength,
} from '../../client/src/utils/contextChips.js';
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
import {
  computeVisualToBitmapTransform,
  mapVisualRectToBitmap,
} from '../../client/src/utils/canvasCompose.js';
import {
  LOCAL_PREVIEW_STRICT_CSP,
  STATIC_ALLOWED_EXT_MIME,
  createLocalFilePreviewSession,
  destroyLocalFilePreviewSession,
  shutdownLocalFilePreviews,
} from '../../server/services/local-file-preview.js';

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

console.log(`\ncheck-r347-visual-annotations: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
