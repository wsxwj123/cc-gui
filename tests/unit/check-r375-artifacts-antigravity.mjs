#!/usr/bin/env node
// r375-artifacts-antigravity 全面白盒单元测试（零第三方依赖，隔离临时 HOME）：
// 覆盖 4 类互斥归类、跨端 session-todos 双向契约、文件名 403/400 与严格 Base64/魔数/Polyglot、
// 并发槽位 429 与断连恢复、GET 偏移 0 64 KiB 魔数复核降级 200+三隔离头、Range 206/416、
// 配额与同名覆写变小 reservedBytes 不变负、评论 Schema/码点/409/413/PUT[]、审阅五态、
// DELETE storage、deleteSessionArtifactStorage、30 天游标清理与归档 Fail-Safe、
// 静/动态受限公网原始 query 白名单（含 file-changes）、导出双护与静态同步 FS 守卫。
// Run: node tests/unit/check-r375-artifacts-antigravity.mjs
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_ARTIFACT_ID_PREFIXES,
  DIFF_ARTIFACT_ID,
  PLAN_ARTIFACT_ID,
  TASK_ARTIFACT_ID,
  isKnownArtifactId,
  storedMediaArtifactId,
  writeMediaArtifactId,
} from '../../server/utils/artifact-id.js';
import {
  TASK_TOOL_NAMES as SERVER_TASK_TOOLS,
  formatTodosMarkdown as serverFormatTodos,
  rebuildTodosFromTaskCalls as serverRebuildTodos,
} from '../../server/utils/session-todos.js';
import {
  TASK_TOOL_NAMES as CLIENT_TASK_TOOLS,
  formatTodosMarkdown as clientFormatTodos,
  rebuildTodosFromTaskCalls as clientRebuildTodos,
} from '../../client/src/utils/todos.js';
import {
  ALLOWED_MEDIA_SPECS,
  acquireMediaUploadSlot,
  clearSessionArtifactMediaStorage,
  decodeAndVerifyMediaUpload,
  deleteSessionArtifactStorage,
  getArtifactStoreRuntimeStats,
  getSessionArtifactComments,
  hasPolyglotMarkupPrefix,
  isPlainObjectNoProto,
  reconcileGlobalMediaBytes,
  resetArtifactStoreRuntimeStateForTest,
  runLazyExpiredMediaCleanup,
  saveArtifactReviewState,
  saveSessionArtifactComments,
  saveSessionArtifactMedia,
  validateCommentsPayload,
  validateMediaFileName,
} from '../../server/services/artifact-store.js';
import {
  clearArtifactsCache,
  getSessionArtifactDiff,
  getSessionArtifactVersion,
  listSessionArtifacts,
} from '../../server/services/session-artifacts.js';
import {
  createArtifactsRouter,
  artifactsBodyErrorHandler,
  isArtifactRouteScopedJsonParserPath,
  mapScopedBodyError,
} from '../../server/routes/artifacts.js';
import fileChangesRouter from '../../server/routes/file-changes.js';
import { setActiveManagedTunnel } from '../../server/services/auth.js';
import {
  checkStrictArtifactReadQuery,
  evaluateManagedTunnelPolicy,
  isRestrictedArtifactWriteEndpoint,
  validateStrictRawQuery,
} from '../../server/services/local-only-gate.js';
import {
  createSerialCommentSyncQueue,
  isArtifactWriteAllowedByAuth,
} from '../../client/src/utils/inlineComments.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-r375-unit-'));
const HOME = path.join(TMP, 'home');
const CLAUDE_DIR = path.join(HOME, '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const WS = path.join(HOME, 'workspace');
const PROJ_HASH = 'r375-proj-hash';
const PROJ_DIR = path.join(PROJECTS_DIR, PROJ_HASH);

fs.mkdirSync(PROJ_DIR, { recursive: true });
fs.mkdirSync(path.join(WS, 'src'), { recursive: true });
fs.mkdirSync(path.join(WS, 'docs'), { recursive: true });
fs.mkdirSync(path.join(HOME, '.claude-gui'), { recursive: true });

// 合法最小魔数载荷（PNG / JPEG / WEBP / GIF / AVIF / MP4 / WEBM）
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x14, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 '), Buffer.alloc(16)]);
const GIF_BYTES = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(16)]);
const AVIF_BYTES = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypavif'), Buffer.from([0, 0, 0, 0]), Buffer.from('mif1avif')]);
const MP4_BYTES = Buffer.concat([
  Buffer.from([0, 0, 0, 24]),
  Buffer.from('ftypisom'),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from('isommp41'),
  Buffer.from([0, 0, 0, 40]),
  Buffer.from('mdat'),
  Buffer.alloc(32, 0x41),
]);
const WEBM_BYTES = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32, 0x42)]);

let sidSeq = 1;
const nextSid = () => `11111111-2222-4333-8444-${String(sidSeq++).padStart(12, '0')}`;

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
}

function mkUser(uuid, parentUuid, text, ts, cwd = WS) {
  return { type: 'user', uuid, parentUuid, timestamp: ts, cwd, message: { role: 'user', content: text } };
}

function mkAssistant(uuid, parentUuid, blocks, ts, cwd = WS) {
  return { type: 'assistant', uuid, parentUuid, timestamp: ts, cwd, message: { role: 'assistant', content: blocks } };
}

function mkToolResult(uuid, parentUuid, toolUseId, content, ts, { isError = false } = {}) {
  return {
    type: 'user',
    uuid,
    parentUuid,
    timestamp: ts,
    cwd: WS,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError }],
    },
  };
}

// 启动测试 Express 服务（对齐 server/index.js：仅对 export 挂全局 jsonParser，media/comments/review 走路由级局部解析）
const app = express();
const exportJsonParser = express.json({ limit: '25mb' });
app.use((req, res, next) => {
  if (req.method === 'POST' && /^\/api(?:-[a-z-]+)?\/artifacts\/export(?:\?|$)/i.test(req.originalUrl || '')) {
    return exportJsonParser(req, res, next);
  }
  return next();
});
app.use('/api', createArtifactsRouter({
  getHome: () => HOME,
  getConfigDir: () => CLAUDE_DIR,
}));
app.use('/api', fileChangesRouter);
app.use('/api-small-quota', createArtifactsRouter({
  getHome: () => HOME,
  getConfigDir: () => CLAUDE_DIR,
  mediaLimits: {
    maxFileBytes: 1024,
    maxSessionBytes: 1500,
    maxSessionFiles: 3,
    maxGlobalBytes: 2200,
  },
}));
app.use('/api', artifactsBodyErrorHandler);

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

function rawRequest(method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, buf, text, body: json });
      });
    });
    req.on('error', reject);
    if (body !== null) {
      if (Buffer.isBuffer(body) || typeof body === 'string') req.write(body);
      else req.write(JSON.stringify(body));
    }
    req.end();
  });
}

function jsonCall(method, urlPath, body = undefined, extraHeaders = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  const headers = { ...extraHeaders };
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
  }
  return rawRequest(method, urlPath, { headers, body: payload });
}

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}\n      ${String(err?.stack || err).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

try {
  console.log('r375-artifacts-antigravity 白盒单元测试');

  await check('1. 跨端 session-todos.js 与 client/src/utils/todos.js 双向同源契约与 artifact-id 扩展', async () => {
    assert.equal(serverRebuildTodos, clientRebuildTodos);
    assert.equal(serverFormatTodos, clientFormatTodos);
    assert.equal(SERVER_TASK_TOOLS, CLIENT_TASK_TOOLS);

    const calls = [
      { name: 'TaskCreate', input: { subject: '步骤一', activeForm: '执行一' }, result: { content: 'Task #1 created' } },
      { name: 'TaskCreate', input: { subject: '步骤二' }, result: 'Task #2 created' },
      { name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } },
      { name: 'TaskUpdate', input: { taskId: '2', status: 'in_progress' } },
    ];
    const todos = serverRebuildTodos(calls);
    assert.equal(todos.length, 2);
    assert.equal(todos[0].status, 'completed');
    assert.equal(todos[1].status, 'in_progress');
    const md = serverFormatTodos(todos);
    assert.match(md, /- \[x\] 步骤一/);
    assert.match(md, /- \[ \] 步骤二/);

    // TodoWrite 最新快照优先
    const snap = serverRebuildTodos([
      ...calls,
      { name: 'TodoWrite', input: { todos: [{ content: '最终任务', status: 'pending' }] } },
    ]);
    assert.equal(snap.length, 1);
    assert.equal(snap[0].content, '最终任务');

    // artifact-id 已知前缀校验
    assert.equal(ALLOWED_ARTIFACT_ID_PREFIXES.has('media'), true);
    assert.equal(isKnownArtifactId(PLAN_ARTIFACT_ID), true);
    assert.equal(isKnownArtifactId(TASK_ARTIFACT_ID), true);
    assert.equal(isKnownArtifactId(DIFF_ARTIFACT_ID), true);
    assert.equal(isKnownArtifactId(writeMediaArtifactId('/tmp/a.png')), true);
    assert.equal(isKnownArtifactId(storedMediaArtifactId('Shot.PNG')), true);
    assert.equal(isKnownArtifactId('unknown:123'), false);
    assert.equal(isKnownArtifactId('MEDIA:abc'), false);
    assert.equal(Object.keys(ALLOWED_MEDIA_SPECS).length, 8);
    assert.equal(Object.hasOwn(ALLOWED_MEDIA_SPECS, 'svg'), false);
    assert.equal(Object.hasOwn(ALLOWED_MEDIA_SPECS, 'mp3'), false);
  });

  await check('2. 四类互斥归类：plan/task/walkthrough、code_diff、media(Write+归档)、interactive_preview 与版本/diff 404 边界', async () => {
    clearArtifactsCache();
    const sid = nextSid();
    const walkthroughFile = path.join(WS, 'docs', 'Walkthrough-r375.md');
    const htmlFile = path.join(WS, 'docs', 'demo.html');
    const svgFile = path.join(WS, 'docs', 'arch.svg');
    const shotFile = path.join(WS, 'docs', 'verify.png');
    const srcFile = path.join(WS, 'src', 'app.js');
    fs.writeFileSync(walkthroughFile, '# Walkthrough\nOK\n');
    fs.writeFileSync(htmlFile, '<!doctype html><h1>Demo</h1>');
    fs.writeFileSync(svgFile, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    fs.writeFileSync(shotFile, PNG_BYTES);
    fs.writeFileSync(srcFile, 'export const v = 2;\n');

    writeJsonl(path.join(PROJ_DIR, `${sid}.jsonl`), [
      mkUser('u1', null, '完整交付', '2026-12-30T10:00:00.000Z'),
      mkAssistant('a1', 'u1', [
        { type: 'tool_use', id: 't1', name: 'ExitPlanMode', input: { plan: '# 实施计划\n- 第一步' } },
        { type: 'tool_use', id: 't2', name: 'TodoWrite', input: { todos: [{ content: '完成任务A', status: 'completed' }, { content: '完成任务B', status: 'pending' }] } },
        { type: 'tool_use', id: 't3', name: 'Write', input: { file_path: walkthroughFile, content: '# Walkthrough\nOK\n' } },
        { type: 'tool_use', id: 't4', name: 'Write', input: { file_path: htmlFile, content: '<!doctype html><h1>Demo</h1>' } },
        { type: 'tool_use', id: 't5', name: 'Write', input: { file_path: svgFile, content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' } },
        { type: 'tool_use', id: 't6', name: 'Write', input: { file_path: shotFile, content: 'binary-placeholder' } },
        { type: 'tool_use', id: 't7', name: 'Edit', input: { file_path: srcFile, old_string: 'v = 1', new_string: 'v = 2' } },
        { type: 'text', text: '普通源码引用 `src/unused.js` 仅保持文本，不入产物。\n```mermaid\ngraph TD;\nA-->B;\n```' },
      ], '2026-12-30T10:01:00.000Z'),
    ]);

    // 再通过 POST /media 归档 1 张截图
    const up = await jsonCall('POST', `/api/sessions/${sid}/artifacts/media?projectHash=${PROJ_HASH}`, {
      fileName: 'Capture_01.PNG',
      mimeType: 'image/png',
      contentBase64: PNG_BYTES.toString('base64'),
    });
    assert.equal(up.status, 200, up.text);
    assert.equal(up.body.fileName, 'capture_01.png');
    assert.ok(up.body.mediaUrl.includes(`?projectHash=${PROJ_HASH}`));

    const list = await listSessionArtifacts({ sessionId: sid, projectHash: PROJ_HASH, home: HOME, configDir: CLAUDE_DIR, sdkRead: async () => null });
    const byId = new Map(list.artifacts.map((a) => [a.id, a]));

    assert.equal(byId.get(PLAN_ARTIFACT_ID)?.artifactKind, 'plan_doc');
    assert.equal(byId.get(PLAN_ARTIFACT_ID)?.artifactSubtype, 'plan');
    assert.equal(byId.get(TASK_ARTIFACT_ID)?.artifactKind, 'plan_doc');
    assert.equal(byId.get(TASK_ARTIFACT_ID)?.artifactSubtype, 'task');
    assert.equal(byId.get(DIFF_ARTIFACT_ID)?.artifactKind, 'code_diff');
    assert.equal(byId.get(DIFF_ARTIFACT_ID)?.filePath, null);
    assert.equal(byId.get(writeMediaArtifactId(shotFile))?.artifactKind, 'media');
    assert.equal(byId.get(up.body.artifactId)?.artifactKind, 'media');
    assert.equal(byId.get(up.body.artifactId)?.filePath, null);

    const wtItem = list.artifacts.find((a) => a.title === 'Walkthrough-r375.md');
    assert.equal(wtItem?.artifactKind, 'plan_doc');
    assert.equal(wtItem?.artifactSubtype, 'walkthrough');

    const svgItem = list.artifacts.find((a) => a.title === 'arch.svg');
    assert.equal(svgItem?.artifactKind, 'interactive_preview');
    assert.equal(svgItem?.artifactSubtype, 'svg');

    // task:session 仅 v1（v2 返 404），diff 返 404
    const tV1 = await getSessionArtifactVersion({ sessionId: sid, projectHash: PROJ_HASH, artifactId: TASK_ARTIFACT_ID, version: 1, home: HOME, configDir: CLAUDE_DIR, sdkRead: async () => null });
    assert.equal(tV1.ok, true);
    assert.match(tV1.content, /完成任务A/);
    await assert.rejects(
      () => getSessionArtifactVersion({ sessionId: sid, projectHash: PROJ_HASH, artifactId: TASK_ARTIFACT_ID, version: 2, home: HOME, configDir: CLAUDE_DIR, sdkRead: async () => null }),
      (e) => e?.status === 404 && e?.code === 'ARTIFACT_NOT_FOUND',
    );
    await assert.rejects(
      () => getSessionArtifactDiff({ sessionId: sid, projectHash: PROJ_HASH, artifactId: TASK_ARTIFACT_ID, fromVersion: 1, toVersion: 1, home: HOME, configDir: CLAUDE_DIR, sdkRead: async () => null }),
      (e) => e?.status === 404 && e?.code === 'ARTIFACT_NOT_FOUND',
    );

    // diff:session 版本与 diff 均返 404
    await assert.rejects(
      () => getSessionArtifactVersion({ sessionId: sid, projectHash: PROJ_HASH, artifactId: DIFF_ARTIFACT_ID, version: 1, home: HOME, configDir: CLAUDE_DIR, sdkRead: async () => null }),
      (e) => e?.status === 404 && e?.code === 'ARTIFACT_NOT_FOUND',
    );
    await assert.rejects(
      () => getSessionArtifactDiff({ sessionId: sid, projectHash: PROJ_HASH, artifactId: DIFF_ARTIFACT_ID, fromVersion: 1, toVersion: 1, home: HOME, configDir: CLAUDE_DIR, sdkRead: async () => null }),
      (e) => e?.status === 404 && e?.code === 'ARTIFACT_NOT_FOUND',
    );

    // 归档媒体仅 v1，v2 返 404，diff 返 404
    const mV1 = await getSessionArtifactVersion({ sessionId: sid, projectHash: PROJ_HASH, artifactId: up.body.artifactId, version: 1, home: HOME, configDir: CLAUDE_DIR, sdkRead: async () => null });
    assert.equal(mV1.ok, true);
    assert.equal(mV1.filePath, null);
    await assert.rejects(
      () => getSessionArtifactVersion({ sessionId: sid, projectHash: PROJ_HASH, artifactId: up.body.artifactId, version: 2, home: HOME, configDir: CLAUDE_DIR, sdkRead: async () => null }),
      (e) => e?.status === 404 && e?.code === 'ARTIFACT_NOT_FOUND',
    );
    await assert.rejects(
      () => getSessionArtifactDiff({ sessionId: sid, projectHash: PROJ_HASH, artifactId: up.body.artifactId, fromVersion: 1, toVersion: 1, home: HOME, configDir: CLAUDE_DIR, sdkRead: async () => null }),
      (e) => e?.status === 404 && e?.code === 'ARTIFACT_NOT_FOUND',
    );
  });

  await check('3. 文件名 403/400 确定性拦截（保留名/ADS/穿越/编码/尾点空格/超长/SVG/音频）与严格 Base64/魔数/Polyglot', async () => {
    // 403 组
    for (const [name, rawSeg] of [
      ['CON.png', null],
      ['nul.mp4', null],
      ['COM1.jpg ', null],
      ['lpt9.webp.', null],
      ['a:stream.png', null],
      ['../a.png', null],
      ['a/b.png', null],
      ['a\\b.png', null],
      ['ok.png', '%2e%2e%2fsecret.png'],
      ['ok.png', 'a%2fb.png'],
      ['ok.png', 'a%5cb.png'],
      ['ok.png', 'a%00.png'],
      ['ok.png', 'a%252f.png'],
    ]) {
      assert.throws(
        () => validateMediaFileName(name, { rawEncodedSegment: rawSeg }),
        (e) => e?.status === 403 && e?.code === 'ARTIFACT_FORBIDDEN',
        `expected 403 for ${name} / ${rawSeg}`,
      );
    }

    // 400 组
    for (const bad of [
      '',
      '.hidden.png',
      'tail-dot.png.',
      'tail-space.png ',
      `${'a'.repeat(117)}.png`,
      '中文.png',
      'vector.svg',
      'sound.mp3',
      'page.html',
      'noext',
    ]) {
      assert.throws(
        () => validateMediaFileName(bad),
        (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
        `expected 400 for ${bad}`,
      );
    }

    // 严格 Base64 与 Polyglot/魔数
    assert.throws(
      () => decodeAndVerifyMediaUpload({ fileName: 'a.png', mimeType: 'image/png', contentBase64: '' }),
      (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
    );
    assert.throws(
      () => decodeAndVerifyMediaUpload({ fileName: 'a.png', mimeType: 'image/png', contentBase64: `data:image/png;base64,${PNG_BYTES.toString('base64')}` }),
      (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
    );
    assert.throws(
      () => decodeAndVerifyMediaUpload({ fileName: 'a.png', mimeType: 'image/png', contentBase64: 'abc' }), // 未 4 对齐
      (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
    );
    assert.throws(
      () => decodeAndVerifyMediaUpload({ fileName: 'a.png', mimeType: 'image/jpeg', contentBase64: PNG_BYTES.toString('base64') }), // MIME 不符
      (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
    );
    const fakeSvg = Buffer.from('\ufeff  <svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    assert.equal(hasPolyglotMarkupPrefix(fakeSvg), true);
    assert.throws(
      () => decodeAndVerifyMediaUpload({ fileName: 'a.png', mimeType: 'image/png', contentBase64: fakeSvg.toString('base64') }),
      (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
    );
    // 全 7 组有效容器（8 后缀）均通过
    for (const [fn, mime, bytes] of [
      ['a.png', 'image/png', PNG_BYTES],
      ['a.jpg', 'image/jpeg', JPEG_BYTES],
      ['a.jpeg', 'image/jpeg', JPEG_BYTES],
      ['a.webp', 'image/webp', WEBP_BYTES],
      ['a.gif', 'image/gif', GIF_BYTES],
      ['a.avif', 'image/avif', AVIF_BYTES],
      ['a.mp4', 'video/mp4', MP4_BYTES],
      ['a.webm', 'video/webm', WEBM_BYTES],
    ]) {
      const dec = decodeAndVerifyMediaUpload({ fileName: fn, mimeType: mime, contentBase64: bytes.toString('base64') });
      assert.equal(dec.fileNameLower, fn);
      assert.equal(dec.buf.length, bytes.length);
    }
  });

  await check('4. 并发槽位超 2 返 429 + Retry-After: 1，客户端断连（close）后槽位可自动恢复', async () => {
    resetArtifactStoreRuntimeStateForTest(HOME);
    const listeners = new Map();
    const fakeRes1 = { once: (ev, fn) => listeners.set(`1:${ev}`, fn), off: () => {} };
    const fakeRes2 = { once: (ev, fn) => listeners.set(`2:${ev}`, fn), off: () => {} };

    const rel1 = acquireMediaUploadSlot(fakeRes1);
    const rel2 = acquireMediaUploadSlot(fakeRes2);
    assert.equal(getArtifactStoreRuntimeStats(HOME).activeMediaUploadCount, 2);

    assert.throws(
      () => acquireMediaUploadSlot(null),
      (e) => e?.status === 429 && e?.code === 'ARTIFACT_UPLOAD_BUSY' && e?.headers?.['Retry-After'] === '1',
    );

    // 模拟请求 1 断连触发 close
    listeners.get('1:close')();
    assert.equal(getArtifactStoreRuntimeStats(HOME).activeMediaUploadCount, 1);
    // 幂等再次释放不得扣成负数
    rel1();
    assert.equal(getArtifactStoreRuntimeStats(HOME).activeMediaUploadCount, 1);

    // 现可重新拿到第 2 槽位
    const rel3 = acquireMediaUploadSlot(null);
    assert.equal(getArtifactStoreRuntimeStats(HOME).activeMediaUploadCount, 2);
    rel2();
    rel3();
    assert.equal(getArtifactStoreRuntimeStats(HOME).activeMediaUploadCount, 0);
  });

  await check('5. GET 偏移 0 64 KiB 魔数复核降级 octet-stream 200+三隔离头，正常视频 Range 206/416 与软链拦截 403', async () => {
    const sid = nextSid();
    // 上传合法 MP4
    const upMp4 = await jsonCall('POST', `/api/sessions/${sid}/artifacts/media?projectHash=${PROJ_HASH}`, {
      fileName: 'clip.mp4',
      mimeType: 'video/mp4',
      contentBase64: MP4_BYTES.toString('base64'),
    });
    assert.equal(upMp4.status, 200, upMp4.text);

    // 正常 Range 请求返回 206
    const r206 = await rawRequest('GET', upMp4.body.mediaUrl, { headers: { Range: 'bytes=0-15' } });
    assert.equal(r206.status, 206);
    assert.equal(r206.headers['content-type'], 'video/mp4');
    assert.equal(r206.headers['x-content-type-options'], 'nosniff');
    assert.equal(r206.headers['content-range'], `bytes 0-15/${MP4_BYTES.length}`);
    assert.equal(r206.buf.length, 16);

    // 越界 Range 返回 416
    const r416 = await rawRequest('GET', upMp4.body.mediaUrl, { headers: { Range: 'bytes=9999-10000' } });
    assert.equal(r416.status, 416);

    // 磁盘预先放置篡改/伪造异常文件（HTML 内容却以 .mp4 命名），携带 Range 发起 GET
    const sessArtDir = path.join(HOME, '.claude-gui', 'artifacts', PROJ_HASH, sid);
    const poisonedName = 'tampered.mp4';
    const poisonedContent = Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>');
    fs.writeFileSync(path.join(sessArtDir, poisonedName), poisonedContent);

    const rDegraded = await rawRequest(
      'GET',
      `/api/sessions/${sid}/artifacts/media/${poisonedName}?projectHash=${PROJ_HASH}`,
      { headers: { Range: 'bytes=0-10' } },
    );
    assert.equal(rDegraded.status, 200, '魔数不符必须忽略 Range 返回 200 全量');
    assert.equal(rDegraded.headers['content-type'], 'application/octet-stream');
    assert.equal(rDegraded.headers['x-content-type-options'], 'nosniff');
    assert.equal(rDegraded.headers['content-security-policy'], "default-src 'none'; sandbox");
    assert.equal(rDegraded.headers['content-disposition'], 'attachment');
    assert.equal(rDegraded.buf.length, poisonedContent.length);

    // 软链媒体文件拦截 403
    const outsideFile = path.join(TMP, 'outside.png');
    fs.writeFileSync(outsideFile, PNG_BYTES);
    fs.symlinkSync(outsideFile, path.join(sessArtDir, 'link.png'));
    const rSym = await rawRequest('GET', `/api/sessions/${sid}/artifacts/media/link.png?projectHash=${PROJ_HASH}`);
    assert.equal(rSym.status, 403);
    assert.equal(rSym.body?.code, 'ARTIFACT_FORBIDDEN');
    assert.equal(rSym.text.includes(TMP), false);
  });

  await check('6. 同名媒体覆写变小（delta < 0）后 reservedBytes/globalMediaBytes 不变负，配额超限 413 不影响评论与审阅态保存', async () => {
    const quotaHome = path.join(TMP, 'quota-home');
    fs.mkdirSync(path.join(quotaHome, '.claude-gui'), { recursive: true });
    const sid = nextSid();
    const bigPng = Buffer.concat([PNG_BYTES, Buffer.alloc(600, 0x11)]);
    const smallPng = Buffer.concat([PNG_BYTES, Buffer.alloc(50, 0x22)]);

    const r1 = await saveSessionArtifactMedia(PROJ_HASH, sid, {
      fileName: 'Shot.PNG',
      mimeType: 'image/png',
      contentBase64: bigPng.toString('base64'),
    }, { home: quotaHome, limits: { maxFileBytes: 1024, maxSessionBytes: 1200, maxSessionFiles: 2, maxGlobalBytes: 1200 } });
    assert.equal(r1.sizeBytes, bigPng.length);
    assert.equal(getArtifactStoreRuntimeStats(quotaHome).globalMediaBytes, bigPng.length);
    assert.equal(getArtifactStoreRuntimeStats(quotaHome).reservedBytes, 0);

    // 同名不同大小写覆写变小（delta < 0）
    const r2 = await saveSessionArtifactMedia(PROJ_HASH, sid, {
      fileName: 'shot.png',
      mimeType: 'image/png',
      contentBase64: smallPng.toString('base64'),
    }, { home: quotaHome, limits: { maxFileBytes: 1024, maxSessionBytes: 1200, maxSessionFiles: 2, maxGlobalBytes: 1200 } });
    assert.equal(r2.sizeBytes, smallPng.length);
    assert.equal(getArtifactStoreRuntimeStats(quotaHome).reservedBytes, 0);
    assert.equal(getArtifactStoreRuntimeStats(quotaHome).globalMediaBytes, smallPng.length);

    // 超会话/全局上限返 413
    const hugePng = Buffer.concat([PNG_BYTES, Buffer.alloc(1200, 0x33)]);
    await assert.rejects(
      () => saveSessionArtifactMedia(PROJ_HASH, sid, {
        fileName: 'second.png',
        mimeType: 'image/png',
        contentBase64: hugePng.toString('base64'),
      }, { home: quotaHome, limits: { maxFileBytes: 2048, maxSessionBytes: 1000, maxSessionFiles: 5, maxGlobalBytes: 1000 } }),
      (e) => e?.status === 413 && e?.code === 'ARTIFACT_QUOTA_EXCEEDED',
    );
    assert.equal(getArtifactStoreRuntimeStats(quotaHome).reservedBytes, 0);

    // 媒体满额后，审阅状态与评论仍独立保存成功（1 MiB 独立上限）
    const rev = await saveArtifactReviewState(PROJ_HASH, sid, PLAN_ARTIFACT_ID, 'in_review', { home: quotaHome });
    assert.equal(rev.ok, true);
    const cmt = await saveSessionArtifactComments(PROJ_HASH, sid, {
      expectedRevision: 0,
      comments: [{ id: 'c1', artifactId: r2.artifactId, comment: '截图清晰', createdAt: Date.now() }],
    }, { home: quotaHome });
    assert.equal(cmt.ok, true);
    assert.equal(cmt.revision, 1);

    // DELETE .../storage 仅清理缓存媒体与 .tmp-*，保留审阅态与评论，且立即扣减 globalMediaBytes
    const sessDir = path.join(quotaHome, '.claude-gui', 'artifacts', PROJ_HASH, sid);
    fs.writeFileSync(path.join(sessDir, '.tmp-orphan'), 'tmp');
    const cleared = await clearSessionArtifactMediaStorage(PROJ_HASH, sid, { home: quotaHome });
    assert.equal(cleared.deletedFiles, 1);
    assert.ok(cleared.freedBytes >= smallPng.length);
    assert.equal(getArtifactStoreRuntimeStats(quotaHome).globalMediaBytes, 0);
    assert.equal(fs.existsSync(path.join(sessDir, 'comments.json')), true);
    assert.equal(fs.existsSync(path.join(sessDir, 'review-state.json')), true);
    assert.equal(fs.existsSync(path.join(sessDir, '.tmp-orphan')), false);
  });

  await check('7. 评论严格 Schema、Unicode 码点边界、409 乐观锁、1 MiB 413 与 PUT [] 清空', async () => {
    const sid = nextSid();
    // 2000 个 Emoji 码点（UTF-16 长度 4000，码点正好 2000）应放行；2001 个 Emoji 应拒 400
    const exactEmoji = '😀'.repeat(2000);
    const overEmoji = '😀'.repeat(2001);
    assert.doesNotThrow(() => validateCommentsPayload({
      expectedRevision: 0,
      comments: [{ id: 'e1', artifactId: PLAN_ARTIFACT_ID, comment: exactEmoji, createdAt: 1 }],
    }));
    assert.throws(
      () => validateCommentsPayload({
        expectedRevision: 0,
        comments: [{ id: 'e2', artifactId: PLAN_ARTIFACT_ID, comment: overEmoji, createdAt: 1 }],
      }),
      (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
    );

    // 拒空 id、空白 id、未知字段、重复 id、__proto__、>100 条、lineEnd < lineStart
    assert.throws(
      () => validateCommentsPayload({
        expectedRevision: 0,
        comments: [{ id: '', artifactId: PLAN_ARTIFACT_ID, comment: 'hi', createdAt: 1 }],
      }),
      (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
    );
    assert.throws(
      () => validateCommentsPayload({
        expectedRevision: 0,
        comments: [{ id: '   ', artifactId: PLAN_ARTIFACT_ID, comment: 'hi', createdAt: 1 }],
      }),
      (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
    );
    const pEmptyId = await jsonCall('PUT', `/api/sessions/${sid}/artifacts/comments?projectHash=${PROJ_HASH}`, {
      expectedRevision: 0,
      comments: [{ id: '', artifactId: PLAN_ARTIFACT_ID, comment: '空 id HTTP 校验', createdAt: 1 }],
    });
    assert.equal(pEmptyId.status, 400);
    assert.equal(pEmptyId.body?.code, 'ARTIFACT_INVALID_PARAM');
    const withProto = JSON.parse('{"expectedRevision":0,"comments":[{"id":"p1","artifactId":"plan:session","comment":"hi","createdAt":1,"__proto__":{"x":1}}]}');
    assert.throws(() => validateCommentsPayload(withProto), (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM');
    assert.throws(
      () => validateCommentsPayload({
        expectedRevision: 0,
        comments: [{ id: 'u1', artifactId: PLAN_ARTIFACT_ID, comment: 'hi', extra: 1, createdAt: 1 }],
      }),
      (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
    );
    assert.throws(
      () => validateCommentsPayload({
        expectedRevision: 0,
        comments: [
          { id: 'dup', artifactId: PLAN_ARTIFACT_ID, comment: 'a', createdAt: 1 },
          { id: 'dup', artifactId: PLAN_ARTIFACT_ID, comment: 'b', createdAt: 2 },
        ],
      }),
      (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
    );
    assert.throws(
      () => validateCommentsPayload({
        expectedRevision: 0,
        comments: [{ id: 'a1', artifactId: PLAN_ARTIFACT_ID, comment: 'a', anchor: { lineStart: 5, lineEnd: 3 }, createdAt: 1 }],
      }),
      (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
    );
    assert.throws(
      () => validateCommentsPayload({
        expectedRevision: 0,
        comments: Array.from({ length: 101 }, (_, i) => ({ id: `id-${i}`, artifactId: PLAN_ARTIFACT_ID, comment: 'x', createdAt: i })),
      }),
      (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
    );

    // HTTP 乐观锁 409 + PUT [] 清空 + 1 MiB 413
    const p1 = await jsonCall('PUT', `/api/sessions/${sid}/artifacts/comments?projectHash=${PROJ_HASH}`, {
      expectedRevision: 0,
      comments: [{ id: 'c1', artifactId: PLAN_ARTIFACT_ID, comment: '第一条', createdAt: 100 }],
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.body.revision, 1);

    const pConflict = await jsonCall('PUT', `/api/sessions/${sid}/artifacts/comments?projectHash=${PROJ_HASH}`, {
      expectedRevision: 0,
      comments: [{ id: 'c2', artifactId: PLAN_ARTIFACT_ID, comment: '旧版本覆盖尝试', createdAt: 200 }],
    });
    assert.equal(pConflict.status, 409);
    assert.equal(pConflict.body.code, 'ARTIFACT_COMMENTS_CONFLICT');
    assert.equal(pConflict.body.revision, 1);

    // 实际落盘 JSON 超过 1 MiB（例如 95 条，每条 2000 汉字 + 4000 汉字引用 ≈ 1.7 MiB UTF-8，在 2mb body 内但超 1 MiB 落盘上限）
    const bigComments = Array.from({ length: 70 }, (_, i) => ({
      id: `big-${i}`,
      artifactId: PLAN_ARTIFACT_ID,
      comment: '汉'.repeat(2000),
      selectedText: '文'.repeat(4000),
      createdAt: i,
    }));
    const pTooLarge = await jsonCall('PUT', `/api/sessions/${sid}/artifacts/comments?projectHash=${PROJ_HASH}`, {
      expectedRevision: 1,
      comments: bigComments,
    });
    assert.equal(pTooLarge.status, 413);
    assert.equal(pTooLarge.body.code, 'ARTIFACT_COMMENTS_TOO_LARGE');

    // PUT [] 清空
    const pClear = await jsonCall('PUT', `/api/sessions/${sid}/artifacts/comments?projectHash=${PROJ_HASH}`, {
      expectedRevision: 1,
      comments: [],
    });
    assert.equal(pClear.status, 200);
    assert.equal(pClear.body.count, 0);
    assert.equal(pClear.body.revision, 2);
    const loaded = await getSessionArtifactComments(PROJ_HASH, sid, { home: HOME });
    assert.equal(loaded.comments.length, 0);
  });

  await check('8. deleteSessionArtifactStorage 写锁内清白名单与 .tmp-*（不盲删未知子目录）及 30 天游标清理 + 归档豁免', async () => {
    const cleanHome = path.join(TMP, 'clean-home');
    const cleanProjects = path.join(cleanHome, '.claude', 'projects');
    fs.mkdirSync(path.join(cleanProjects, PROJ_HASH), { recursive: true });

    const sidDel = nextSid();
    await saveSessionArtifactMedia(PROJ_HASH, sidDel, {
      fileName: 'del.png',
      mimeType: 'image/png',
      contentBase64: PNG_BYTES.toString('base64'),
    }, { home: cleanHome });
    const delDir = path.join(cleanHome, '.claude-gui', 'artifacts', PROJ_HASH, sidDel);
    fs.writeFileSync(path.join(delDir, '.tmp-leftover'), 'x');
    const unknownSub = path.join(delDir, 'keep-unknown-subdir');
    fs.mkdirSync(unknownSub, { recursive: true });
    fs.writeFileSync(path.join(unknownSub, 'keep.txt'), 'safe');

    const delRes = await deleteSessionArtifactStorage(PROJ_HASH, sidDel, { home: cleanHome });
    assert.equal(delRes.skipped, false);
    assert.equal(fs.existsSync(path.join(delDir, 'del.png')), false);
    assert.equal(fs.existsSync(path.join(delDir, '.tmp-leftover')), false);
    assert.equal(fs.existsSync(path.join(unknownSub, 'keep.txt')), true, '绝不递归盲删未知子目录');

    // 30 天清理：创建 3 个会话：已归档（豁免）、评论近期活跃（豁免）、彻底过期（被清理）
    const sidArchived = nextSid();
    const sidRecentCmt = nextSid();
    const sidExpired = nextSid();
    const nowMs = Date.now();
    const oldDate = new Date(nowMs - 35 * 24 * 60 * 60 * 1000);

    for (const s of [sidArchived, sidRecentCmt, sidExpired]) {
      await saveSessionArtifactMedia(PROJ_HASH, s, {
        fileName: 'old.png',
        mimeType: 'image/png',
        contentBase64: PNG_BYTES.toString('base64'),
      }, { home: cleanHome });
      const d = path.join(cleanHome, '.claude-gui', 'artifacts', PROJ_HASH, s);
      // 回改 manifest.updatedAt 与媒体 mtime 为 35 天前
      const mf = JSON.parse(fs.readFileSync(path.join(d, 'manifest.json'), 'utf8'));
      mf.updatedAt = oldDate.getTime();
      fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(mf));
      fs.utimesSync(path.join(d, 'old.png'), oldDate, oldDate);
    }

    // sidArchived 标记归档
    fs.writeFileSync(path.join(cleanProjects, PROJ_HASH, `${sidArchived}.jsonl.archived`), String(nowMs));
    // sidRecentCmt 有近期评论（mtime 为当前时间）
    await saveSessionArtifactComments(PROJ_HASH, sidRecentCmt, {
      expectedRevision: 0,
      comments: [{ id: 'recent-1', artifactId: PLAN_ARTIFACT_ID, comment: '近期活跃', createdAt: nowMs }],
    }, { home: cleanHome });

    const sweep = await runLazyExpiredMediaCleanup({
      home: cleanHome,
      projectsDir: cleanProjects,
      nowMs,
      force: true,
    });
    assert.equal(sweep.ran, true);
    assert.equal(sweep.cleanedSessions, 1);
    assert.equal(fs.existsSync(path.join(cleanHome, '.claude-gui', 'artifacts', PROJ_HASH, sidArchived, 'old.png')), true, '归档会话必须豁免');
    assert.equal(fs.existsSync(path.join(cleanHome, '.claude-gui', 'artifacts', PROJ_HASH, sidRecentCmt, 'old.png')), true, 'comments.json 近期活跃必须豁免');
    assert.equal(fs.existsSync(path.join(cleanHome, '.claude-gui', 'artifacts', PROJ_HASH, sidExpired, 'old.png')), false, '完全过期缓存媒体应被清理');
  });

  await check('9. 静/动态受限公网精确原始 query 白名单（含 file-changes）与导出双护（禁 query / 8.3 短名）', async () => {
    const sid = nextSid();
    // 合法白名单放行
    for (const url of [
      `/api/sessions/${sid}/artifacts?projectHash=${PROJ_HASH}`,
      `/api/sessions/${sid}/artifacts/comments?projectHash=${PROJ_HASH}`,
      `/api/sessions/${sid}/artifacts/media/a.png?projectHash=${PROJ_HASH}`,
      `/api/sessions/${sid}/artifacts/plan:session/versions/1?projectHash=${PROJ_HASH}`,
      `/api/sessions/${sid}/artifacts/plan:session/diff?projectHash=${PROJ_HASH}&from=1&to=2`,
      `/api/sessions/${sid}/file-changes?projectHash=${PROJ_HASH}`,
    ]) {
      const pathOnly = url.split('?')[0];
      assert.equal(checkStrictArtifactReadQuery('GET', pathOnly, pathOnly, url).ok, true, `GET allowed: ${url}`);
      assert.equal(checkStrictArtifactReadQuery('HEAD', pathOnly, pathOnly, url).ok, true, `HEAD allowed: ${url}`);
      assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'GET', pathOnly, pathOnly, { rawUrl: url }).allowed, true);
      assert.equal(evaluateManagedTunnelPolicy('standard', 'GET', pathOnly, pathOnly, { rawUrl: url }).allowed, true);
    }

    // 非白名单、空段、裸键、重复键、编码键、嵌套键一律拒收（含 file-changes）
    const badQueries = [
      `?projectHash=${PROJ_HASH}&`,
      `?&projectHash=${PROJ_HASH}`,
      '?projectHash',
      `?projectHash=${PROJ_HASH}&projectHash=other`,
      `?projectHash=${PROJ_HASH}&extra=1`,
      `?%70rojectHash=${PROJ_HASH}`,
      `?projectHash[0]=${PROJ_HASH}`,
      `?projectHash%5B0%5D=${PROJ_HASH}`,
      '?',
    ];
    for (const q of badQueries) {
      const fcUrl = `/api/sessions/${sid}/file-changes${q}`;
      const fcPath = `/api/sessions/${sid}/file-changes`;
      assert.equal(checkStrictArtifactReadQuery('GET', fcPath, fcPath, fcUrl).ok, false, `file-changes must reject ${q}`);
      assert.equal(evaluateManagedTunnelPolicy('standard', 'GET', fcPath, fcPath, { rawUrl: fcUrl }).allowed, false);
      assert.equal(evaluateManagedTunnelPolicy('readonly-approve', 'HEAD', fcPath, fcPath, { rawUrl: fcUrl }).allowed, false);
      assert.equal(validateStrictRawQuery(fcUrl, new Set(['projectHash'])).ok, false);
    }

    // 静态受限写/清理/导出识别
    assert.equal(isRestrictedArtifactWriteEndpoint('PUT', `/api/sessions/${sid}/artifacts/comments`), true);
    assert.equal(isRestrictedArtifactWriteEndpoint('PUT', `/api/sessions/${sid}/artifacts/plan:session/review`), true);
    assert.equal(isRestrictedArtifactWriteEndpoint('POST', `/api/sessions/${sid}/artifacts/media`), true);
    assert.equal(isRestrictedArtifactWriteEndpoint('DELETE', `/api/sessions/${sid}/artifacts/storage`), true);
    assert.equal(isRestrictedArtifactWriteEndpoint('POST', '/api/artifacts/export'), true);

    // POST /api/artifacts/export 拒任意 query 与 8.3 短名 CLAUDE~1
    const rQuery = await jsonCall('POST', '/api/artifacts/export?extra=1', { content: '# hi', fileName: 'ok.md' });
    assert.equal(rQuery.status, 400);
    assert.equal(rQuery.body?.code, 'ARTIFACT_INVALID_PARAM');

    const rShort = await jsonCall('POST', '/api/artifacts/export', {
      content: '# hi',
      targetPath: path.join(HOME, 'CLAUDE~1', 'evil.md'),
    });
    assert.equal(rShort.status, 403);
    assert.equal(rShort.body?.code, 'ARTIFACT_EXPORT_FORBIDDEN');
  });

  await check('10. 静态守卫：artifact-store.js 零同步 *Sync FS 调用且零「制品」文案残留', async () => {
    const raw = fs.readFileSync(path.join(ROOT, 'server/services/artifact-store.js'), 'utf8');
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
    assert.equal(
      /\b(?:realpath|stat|lstat|readdir|readlink|access|exists|open|readFile|writeFile|mkdir|unlink|rmdir|rename|chmod)Sync\b/.test(stripped),
      false,
      'artifact-store.js 不得含任何同步 FS 调用',
    );
    assert.equal(stripped.replace(/复制品/g, '').includes('制品'), false, 'artifact-store.js 不得残留「制品」术语');
  });

  await check('11. [M1] isArtifactWriteAllowedByAuth 判定顺序（viaTunnel 优先于 isLocal）与局域网直连放行', async () => {
    // Fail-Closed：未解析态、静态隧道、受限动态隧道、异常混合态、缺失 viaTunnel 均返回 false
    assert.equal(isArtifactWriteAllowedByAuth(null), false);
    assert.equal(isArtifactWriteAllowedByAuth(undefined), false);
    assert.equal(isArtifactWriteAllowedByAuth({ resolved: false, isLocal: true, viaTunnel: false }), false);
    assert.equal(isArtifactWriteAllowedByAuth({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: null }), false);
    assert.equal(isArtifactWriteAllowedByAuth({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'standard' }), false);
    assert.equal(isArtifactWriteAllowedByAuth({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'readonly-approve' }), false);
    assert.equal(isArtifactWriteAllowedByAuth({ resolved: true, isLocal: true, viaTunnel: true, accessProfile: 'standard' }), false, '异常混合态必须 Fail-Closed');
    assert.equal(isArtifactWriteAllowedByAuth({ resolved: true, isLocal: true, viaTunnel: true, accessProfile: null }), false, '异常混合静态隧道态必须 Fail-Closed');
    assert.equal(isArtifactWriteAllowedByAuth({ resolved: true, isLocal: false }), false, '缺失 viaTunnel 的非本机态必须 Fail-Closed');

    // 放行：本机直连、局域网直连、动态 lan-parity
    assert.equal(isArtifactWriteAllowedByAuth({ resolved: true, isLocal: true, viaTunnel: false, accessProfile: null }), true);
    assert.equal(isArtifactWriteAllowedByAuth({ resolved: true, isLocal: false, viaTunnel: false, accessProfile: null }), true, '局域网 LAN 直连必须放行');
    assert.equal(isArtifactWriteAllowedByAuth({ resolved: true, isLocal: false, viaTunnel: true, accessProfile: 'lan-parity' }), true);
  });

  await check('12. [M2] 30 天惰性清理未显式传 home/projectsDir 时兼容 CLAUDE_CONFIG_DIR 归档豁免', async () => {
    const envHome = path.join(TMP, 'm2-env-home');
    const customConfigDir = path.join(TMP, 'm2-custom-claude-config');
    fs.mkdirSync(path.join(envHome, '.claude', 'projects', PROJ_HASH), { recursive: true });
    fs.mkdirSync(path.join(customConfigDir, 'projects', PROJ_HASH), { recursive: true });

    const sidArchivedInCustom = nextSid();
    const sidExpired = nextSid();
    const nowMs = Date.now();
    const oldDate = new Date(nowMs - 35 * 24 * 60 * 60 * 1000);

    for (const s of [sidArchivedInCustom, sidExpired]) {
      await saveSessionArtifactMedia(PROJ_HASH, s, {
        fileName: 'stale.png',
        mimeType: 'image/png',
        contentBase64: PNG_BYTES.toString('base64'),
      }, { home: envHome });
      const d = path.join(envHome, '.claude-gui', 'artifacts', PROJ_HASH, s);
      const mf = JSON.parse(fs.readFileSync(path.join(d, 'manifest.json'), 'utf8'));
      mf.updatedAt = oldDate.getTime();
      fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(mf));
      fs.utimesSync(path.join(d, 'stale.png'), oldDate, oldDate);
    }

    // 仅在自定义 CLAUDE_CONFIG_DIR/projects 下写归档标记，默认 ~/.claude/projects 下无标记
    fs.writeFileSync(path.join(customConfigDir, 'projects', PROJ_HASH, `${sidArchivedInCustom}.jsonl.archived`), String(nowMs));

    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    try {
      process.env.HOME = envHome;
      process.env.USERPROFILE = envHome;
      process.env.CLAUDE_CONFIG_DIR = customConfigDir;
      const sweep = await runLazyExpiredMediaCleanup({ nowMs, force: true });
      assert.equal(sweep.ran, true);
      assert.equal(sweep.cleanedSessions, 1);
    } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    }

    assert.equal(
      fs.existsSync(path.join(envHome, '.claude-gui', 'artifacts', PROJ_HASH, sidArchivedInCustom, 'stale.png')),
      true,
      '自定义 CLAUDE_CONFIG_DIR 下的归档会话媒体必须豁免清理',
    );
    assert.equal(
      fs.existsSync(path.join(envHome, '.claude-gui', 'artifacts', PROJ_HASH, sidExpired, 'stale.png')),
      false,
      '未归档过期媒体应被正常清理',
    );
  });

  await check('13. [M3] createSerialCommentSyncQueue 同窗口评论串行排队（合并中间帧、零自触发 409、冲突与 reset 清空）', async () => {
    let serverRev = 0;
    let savedIds = [];
    const sentCalls = [];
    const gates = [];

    const q = createSerialCommentSyncQueue(async (list) => {
      const expected = serverRev;
      sentCalls.push({ expected, ids: list.map((x) => x.id) });
      await new Promise((resolve) => gates.push(resolve));
      if (expected !== serverRev) {
        return { ok: false, status: 409 };
      }
      serverRev += 1;
      savedIds = list.map((x) => x.id);
      return { ok: true, revision: serverRev };
    });

    // 连续触发 3 次快照，第 1 帧在途期间合并中间帧 2，仅补发最新帧 3
    q.enqueue([{ id: 'c1' }]);
    q.enqueue([{ id: 'c1' }, { id: 'c2' }]);
    q.enqueue([{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }]);
    assert.equal(q.getState().inFlight, true);
    assert.equal(q.getState().hasPending, true);
    assert.equal(sentCalls.length, 1);

    // 释放第 1 次 PUT
    gates.shift()();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sentCalls.length, 2);
    assert.deepEqual(sentCalls[1], { expected: 1, ids: ['c1', 'c2', 'c3'] });

    // 释放第 2 次 PUT
    gates.shift()();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(q.getState().inFlight, false);
    assert.equal(q.getState().hasPending, false);
    assert.deepEqual(savedIds, ['c1', 'c2', 'c3']);
    assert.equal(serverRev, 2);

    // 场景 2：真实外部 409 冲突时立即停止续发并清空 pending
    let conflictCalls = 0;
    const conflictGates = [];
    const qConflict = createSerialCommentSyncQueue(async () => {
      conflictCalls += 1;
      await new Promise((resolve) => conflictGates.push(resolve));
      return { ok: false, status: 409 };
    });
    qConflict.enqueue([{ id: 'x1' }]);
    qConflict.enqueue([{ id: 'x1' }, { id: 'x2' }]);
    assert.equal(qConflict.getState().hasPending, true);
    conflictGates.shift()();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(conflictCalls, 1, '收到外部 409 后不得继续重发排队帧');
    assert.equal(qConflict.getState().hasPending, false);
    assert.equal(qConflict.getState().inFlight, false);

    // 场景 3：会话切换/卸载调用 reset() 清空原排队且允许新会话立刻入队发送而不被旧请求干扰
    const resetSent = [];
    const resetGates = [];
    const qReset = createSerialCommentSyncQueue(async (list) => {
      resetSent.push(list.map((x) => x.id));
      await new Promise((resolve) => resetGates.push(resolve));
      return { ok: true };
    });
    qReset.enqueue([{ id: 'old-1' }]);
    qReset.enqueue([{ id: 'old-1' }, { id: 'old-2' }]);
    qReset.reset();
    assert.equal(qReset.getState().hasPending, false);
    assert.equal(qReset.getState().inFlight, false);
    // 切到新会话后立刻发新评论，不受旧会话尚未结束的请求阻塞
    qReset.enqueue([{ id: 'new-1' }]);
    assert.equal(resetSent.length, 2);
    assert.deepEqual(resetSent[1], ['new-1']);
    // 释放旧会话请求：不得清空或干扰新会话，也不得重发 old-2
    resetGates.shift()();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(resetSent.length, 2, 'reset 后原会话排队快照不得继续发送');
    assert.equal(qReset.getState().inFlight, true, '旧会话结束不得错误重置新会话 inFlight');
    resetGates.shift()();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(qReset.getState().inFlight, false);
  });

  await check('14. [S1] 独立挂载 artifacts 与 file-changes 路由的受限公网 query 403 双检', async () => {
    const sid = nextSid();
    const tunnelHost = 'r375-s1-audit.trycloudflare.com';
    setActiveManagedTunnel({
      hostname: tunnelHost,
      mode: 'quick',
      accessProfile: 'standard',
      startedAt: Date.now(),
    });
    try {
      const restrictedEndpoints = [
        `/api/sessions/${sid}/artifacts`,
        `/api/sessions/${sid}/artifacts/comments`,
        `/api/sessions/${sid}/artifacts/media/clip.mp4`,
        `/api/sessions/${sid}/artifacts/plan:session/versions/1`,
        `/api/sessions/${sid}/artifacts/plan:session/diff`,
        `/api/sessions/${sid}/file-changes`,
      ];
      for (const base of restrictedEndpoints) {
        for (const badQ of [
          `?projectHash=${PROJ_HASH}&extra=1`,
          `?%70rojectHash=${PROJ_HASH}`,
          `?projectHash=${PROJ_HASH}&`,
          '?projectHash',
        ]) {
          const rGet = await rawRequest('GET', `${base}${badQ}`, { headers: { Host: tunnelHost } });
          assert.equal(rGet.status, 403, `GET ${base}${badQ} 必须被路由双检返 403`);
          assert.equal(rGet.body?.code, 'LOCAL_ONLY');

          const rHead = await rawRequest('HEAD', `${base}${badQ}`, { headers: { Host: tunnelHost } });
          assert.equal(rHead.status, 403, `HEAD ${base}${badQ} 必须被路由双检返 403`);
          assert.equal(rHead.buf.length, 0);
        }
      }

      // 合法白名单参数不被误杀（不会返 403）
      const okList = await rawRequest('GET', `/api/sessions/${sid}/artifacts?projectHash=${PROJ_HASH}`, { headers: { Host: tunnelHost } });
      assert.notEqual(okList.status, 403);
      const okComments = await rawRequest('GET', `/api/sessions/${sid}/artifacts/comments?projectHash=${PROJ_HASH}`, { headers: { Host: tunnelHost } });
      assert.equal(okComments.status, 200);
      const okDiff = await rawRequest('GET', `/api/sessions/${sid}/artifacts/plan:session/diff?projectHash=${PROJ_HASH}&from=1&to=2`, { headers: { Host: tunnelHost } });
      assert.notEqual(okDiff.status, 403);
      const okFc = await rawRequest('GET', `/api/sessions/${sid}/file-changes?projectHash=${PROJ_HASH}`, { headers: { Host: tunnelHost } });
      assert.notEqual(okFc.status, 403);
    } finally {
      setActiveManagedTunnel(null);
    }
  });

  await check('15. [S2] mutationEpoch 保护并发对账不覆写变更字节，且 manifest.json 写失败不漏算已落盘字节', async () => {
    const s2Home = path.join(TMP, 's2-quota-home');
    fs.mkdirSync(path.join(s2Home, '.claude-gui'), { recursive: true });
    const sidA = nextSid();
    const sidB = nextSid();

    await saveSessionArtifactMedia(PROJ_HASH, sidA, {
      fileName: 'a.png',
      mimeType: 'image/png',
      contentBase64: PNG_BYTES.toString('base64'),
    }, { home: s2Home });
    await saveSessionArtifactMedia(PROJ_HASH, sidB, {
      fileName: 'b.png',
      mimeType: 'image/png',
      contentBase64: PNG_BYTES.toString('base64'),
    }, { home: s2Home });
    const statsBefore = getArtifactStoreRuntimeStats(s2Home);
    assert.equal(statsBefore.globalMediaBytes, PNG_BYTES.length * 2);
    const epochBefore = statsBefore.mutationEpoch;

    // 填充 300 个空会话目录拉长串行异步扫盘窗口（仍在 RECONCILE_MAX_DIRS=500 完整对账范围内），确保并发清库在扫盘中途递增 mutationEpoch
    const projArtDir = path.join(s2Home, '.claude-gui', 'artifacts', PROJ_HASH);
    for (let i = 0; i < 300; i += 1) {
      fs.mkdirSync(path.join(projArtDir, nextSid()), { recursive: true });
    }

    // 同一 tick 并发触发 60s 强制对账与清库扣减：对账期间发生 mutationEpoch 变化，旧扫盘结果不得覆写回 2 倍大小
    const pRec = reconcileGlobalMediaBytes(s2Home, { force: true });
    const clearRes = await clearSessionArtifactMediaStorage(PROJ_HASH, sidA, { home: s2Home });
    const recRes = await pRec;
    assert.equal(clearRes.deletedFiles, 1);
    const statsAfter = getArtifactStoreRuntimeStats(s2Home);
    assert.ok(statsAfter.mutationEpoch > epochBefore);
    assert.equal(statsAfter.globalMediaBytes, PNG_BYTES.length, '并发对账不得把已扣减的 globalMediaBytes 覆写回旧值');
    assert.equal(recRes.reconciled, false);
    assert.equal(recRes.skippedByConcurrentMutation, true);

    // 静默状态下再执行一次对账，应成功对账并保持准确字节数
    const recClean = await reconcileGlobalMediaBytes(s2Home, { force: true });
    assert.equal(recClean.reconciled, true);
    assert.equal(recClean.bytes, PNG_BYTES.length);

    // manifest.json 目标被占位为目录（导致 manifest.json 写入失败）：媒体落盘后仍须同步更新账本且 reservedBytes 归零
    const sidFailMf = nextSid();
    const mfBlockDir = path.join(s2Home, '.claude-gui', 'artifacts', PROJ_HASH, sidFailMf, 'manifest.json');
    fs.mkdirSync(mfBlockDir, { recursive: true });
    const saved = await saveSessionArtifactMedia(PROJ_HASH, sidFailMf, {
      fileName: 'after-mf-fail.png',
      mimeType: 'image/png',
      contentBase64: PNG_BYTES.toString('base64'),
    }, { home: s2Home });
    assert.equal(saved.ok, true);
    assert.equal(
      fs.existsSync(path.join(s2Home, '.claude-gui', 'artifacts', PROJ_HASH, sidFailMf, 'after-mf-fail.png')),
      true,
    );
    const statsAfterFailMf = getArtifactStoreRuntimeStats(s2Home);
    assert.equal(statsAfterFailMf.reservedBytes, 0, 'manifest 写入失败时 reservedBytes 仍须清零');
    assert.equal(statsAfterFailMf.globalMediaBytes, PNG_BYTES.length * 2, 'manifest 写入失败时已落盘媒体字节不得漏算');
  });

  await check('16. [S3] 非法原型拦截、媒体上传未知顶层键 400、encoding.unsupported 返 415 及 handleExport 首行权限守卫', async () => {
    const sid = nextSid();
    // 原型严格白名单：仅 Object.prototype 与 null 原型允许
    assert.equal(isPlainObjectNoProto({ a: 1 }), true);
    assert.equal(isPlainObjectNoProto(Object.create(null)), true);
    assert.equal(isPlainObjectNoProto(new Date()), false);
    assert.equal(isPlainObjectNoProto(new Map()), false);
    assert.equal(isPlainObjectNoProto(/abc/), false);
    assert.equal(isPlainObjectNoProto([]), false);
    assert.equal(isPlainObjectNoProto(JSON.parse('{"__proto__":{"polluted":1}}')), false);

    // saveSessionArtifactMedia 拒绝未知顶层字段
    await assert.rejects(
      () => saveSessionArtifactMedia(PROJ_HASH, sid, {
        fileName: 'ok.png',
        mimeType: 'image/png',
        contentBase64: PNG_BYTES.toString('base64'),
        extraEvilField: true,
      }, { home: HOME }),
      (e) => e?.status === 400 && e?.code === 'ARTIFACT_INVALID_PARAM',
    );
    const rExtra = await jsonCall('POST', `/api/sessions/${sid}/artifacts/media?projectHash=${PROJ_HASH}`, {
      fileName: 'ok.png',
      mimeType: 'image/png',
      contentBase64: PNG_BYTES.toString('base64'),
      unexpected: 123,
    });
    assert.equal(rExtra.status, 400);
    assert.equal(rExtra.body?.code, 'ARTIFACT_INVALID_PARAM');

    // mapScopedBodyError 显式映射 encoding.unsupported / charset.unsupported 为 415，其余 4xx 映射 400（不落入 500）
    const eEnc = mapScopedBodyError({ type: 'encoding.unsupported', status: 415 }, 'media');
    assert.equal(eEnc?.status, 415);
    assert.equal(eEnc?.code, 'ARTIFACT_INVALID_PARAM');
    const eCs = mapScopedBodyError({ type: 'charset.unsupported', status: 415 }, 'comments');
    assert.equal(eCs?.status, 415);
    assert.equal(eCs?.code, 'ARTIFACT_INVALID_PARAM');
    const eOther = mapScopedBodyError({ type: 'request.aborted', status: 400 }, 'review');
    assert.equal(eOther?.status, 400);
    assert.equal(eOther?.code, 'ARTIFACT_INVALID_PARAM');

    // HTTP 实测 Content-Encoding: br-unsupported 触发 express.json encoding.unsupported -> 415
    const rEnc = await rawRequest('POST', `/api/sessions/${sid}/artifacts/media?projectHash=${PROJ_HASH}`, {
      headers: {
        'Content-Type': 'application/json',
        'Content-Encoding': 'br-unsupported',
      },
      body: '{}',
    });
    assert.equal(rEnc.status, 415);
    assert.equal(rEnc.body?.code, 'ARTIFACT_INVALID_PARAM');

    // 静态检查 ArtifactsPanel.jsx handleExport 首行权限守卫
    const panelSrc = fs.readFileSync(path.join(ROOT, 'client/src/components/ArtifactsPanel.jsx'), 'utf8');
    assert.match(
      panelSrc,
      /const handleExport = useCallback\(async \(\) => \{\s*if \(!canMutateArtifacts\) return;/,
      'ArtifactsPanel.jsx handleExport 首行必须校验 canMutateArtifacts',
    );
  });

  await check('17. [裁判建议 #4] isArtifactRouteScopedJsonParserPath 对 POST 与 PUT 编码段对称拦截', async () => {
    const sid = nextSid();
    assert.equal(isArtifactRouteScopedJsonParserPath({ method: 'POST', originalUrl: `/api/sessions/${sid}/artifacts/media?projectHash=${PROJ_HASH}` }), true);
    assert.equal(isArtifactRouteScopedJsonParserPath({ method: 'POST', originalUrl: `/api/sessions/${sid}/artifacts/%6dedia?projectHash=${PROJ_HASH}` }), true);
    assert.equal(isArtifactRouteScopedJsonParserPath({ method: 'PUT', originalUrl: `/api/sessions/${sid}/artifacts/comments?projectHash=${PROJ_HASH}` }), true);
    assert.equal(isArtifactRouteScopedJsonParserPath({ method: 'PUT', originalUrl: `/api/sessions/${sid}/artifacts/%63omments?projectHash=${PROJ_HASH}` }), true);
    assert.equal(isArtifactRouteScopedJsonParserPath({ method: 'PUT', originalUrl: `/api/sessions/${sid}/artifacts/plan:session/review?projectHash=${PROJ_HASH}` }), true);
    assert.equal(isArtifactRouteScopedJsonParserPath({ method: 'PUT', originalUrl: `/api/sessions/${sid}/artifacts/plan:session/%72eview?projectHash=${PROJ_HASH}` }), true);
    assert.equal(isArtifactRouteScopedJsonParserPath({ method: 'PUT', originalUrl: `/api/sessions/${sid}/artifacts/plan%3asession/%72eview` }), true);
    assert.equal(isArtifactRouteScopedJsonParserPath({ method: 'GET', originalUrl: `/api/sessions/${sid}/artifacts/%63omments` }), false);
    assert.equal(isArtifactRouteScopedJsonParserPath({ method: 'PUT', originalUrl: `/api/sessions/${sid}/other` }), false);
  });
} finally {
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(failed ? `\ncheck-r375-artifacts-antigravity: ${passed} passed, ${failed} failed` : `\ncheck-r375-artifacts-antigravity: ${passed}/${passed} passed`);
process.exit(failed ? 1 : 0);
