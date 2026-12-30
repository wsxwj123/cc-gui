// r375-artifacts-antigravity 后端 HTTP API 纯黑盒验收测试（T01–T14，覆盖 §1/§2/A01–A02/A05–A08）
// 仅依据 .devflow/r375-artifacts-antigravity-接口.md 编写，零内部模块导入，零内部层 Mock。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  REVIEW_STATES,
  assertErrorContract,
  findFilesByName,
  httpRaw,
  makeAvif,
  makeGif,
  makeJpeg,
  makeMp4,
  makePng,
  makeSizedPng,
  makeStaticSvg,
  makeWebm,
  makeWebp,
  startIsolatedServer,
  tcpRawHttp,
  uniq,
} from './helpers/harness.mjs';

function makeValidComment(artifactId, overrides = {}) {
  return {
    id: overrides.id ?? uniq('cmt-'),
    artifactId,
    comment: overrides.comment ?? '需要补充边界校验说明',
    ...(overrides.selectedText !== undefined ? { selectedText: overrides.selectedText } : { selectedText: '关键段落摘录' }),
    ...(overrides.anchor !== undefined ? { anchor: overrides.anchor } : { anchor: { lineStart: 1, lineEnd: 3, blockIndex: 0 } }),
    createdAt: overrides.createdAt ?? Date.now(),
    ...(overrides.extra || {}),
  };
}

// ===========================================================================
// T01 [§1/§2/A01] 四类产物分类、排除规则、新增契约字段与 HEAD / file-changes 按需加载
// ===========================================================================
test('T01 [§1/§2/A01] 四类产物分类、排除规则、新增字段与 file-changes/HEAD 接口', async () => {
  const srv = await startIsolatedServer({ tag: 't01' });
  try {
    const ws = srv.createWorkspace('t01-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T01 四类产物会话' });

    const docPath = path.join(ws.cwd, 'docs', 'design-spec.md');
    const metaPath = path.join(ws.cwd, 'CLAUDE.md');
    const codePath = path.join(ws.cwd, 'src', 'app.js');
    const refOnlyPath = path.join(ws.cwd, 'src', 'ref-only.js');
    const htmlPath = path.join(ws.cwd, 'docs', 'widget.html');
    const svgPath = path.join(ws.cwd, 'docs', 'diagram.svg');

    srv.writeDiskFile(refOnlyPath, 'export const onlyMentioned = true;\n');
    srv.writeDiskFile(metaPath, '# Project Meta\n');

    b.addUser('生成计划、任务清单、文档、代码修改、网页、矢量图并仅提及普通源码文件');
    b.addPlan('# T01 实施计划\n\n- 步骤 1\n- 步骤 2');
    b.addTodoWrite([
      { content: '梳理接口', status: 'completed', activeForm: '梳理接口中' },
      { content: '补齐验证', status: 'in_progress', activeForm: '补齐验证中' },
    ]);
    b.addWrite(docPath, '# Design Spec\n\n初始文档内容\n');
    b.addWrite(metaPath, '# Project Meta Updated\n');
    b.addWrite(codePath, 'export const version = 1;\n');
    b.addEdit(codePath, 'version = 1', 'version = 2');
    srv.writeDiskFile(codePath, 'export const version = 2;\n');
    b.addWrite(htmlPath, '<!doctype html><html><body><h1>Interactive</h1></body></html>\n');
    b.addWrite(svgPath, makeStaticSvg('T01_ARCH'));
    b.addAssistantText('另外可以参考 `src/ref-only.js` 中的导出常量（仅正文提及，未生成产物）。');
    const sess = b.flush();

    // 上传截图作为 media 产物
    const up = await srv.uploadMedia(sess.sid, sess.hash, {
      fileName: 'verify-shot.png',
      mimeType: 'image/png',
      bytes: makePng(24, 16),
    });
    assert.ok([200, 201].includes(up.status), `上传截图应成功: ${up.status} ${up.text}`);
    assert.equal(up.json?.ok, true);

    // HEAD 探测
    const headList = await srv.api('HEAD', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(headList.status, 200, `HEAD artifacts 应返 200，实际 ${headList.status}`);
    const headChanges = await srv.api('HEAD', `/api/sessions/${sess.sid}/file-changes?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(headChanges.status, 200, `HEAD file-changes 应返 200，实际 ${headChanges.status}`);

    // GET 列表校验四类分类与新增字段
    const listRes = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(listRes.status, 200, listRes.text);
    assert.equal(listRes.json?.ok, true);
    assert.ok(Array.isArray(listRes.json?.artifacts), 'artifacts 应为数组');

    const artifacts = listRes.json.artifacts;
    const findBy = (pred, label) => {
      const hit = artifacts.find(pred);
      assert.ok(hit, `未找到期望产物: ${label}；现有=${JSON.stringify(artifacts.map((a) => ({ title: a.title, artifactKind: a.artifactKind, category: a.category, subtype: a.artifactSubtype })))}`);
      return hit;
    };

    // 计划与文档：计划 + 任务清单 + design-spec.md
    const planArt = findBy((a) => a.artifactKind === 'plan_doc' && /plan|计划/i.test(`${a.artifactSubtype || ''} ${a.title || ''}`), '计划');
    assert.equal(planArt.reviewState, 'draft', '默认 reviewState 应为 draft');
    assert.equal(planArt.pendingCommentCount, 0, '默认 pendingCommentCount 应为 0');

    const todoArt = findBy((a) => a.artifactKind === 'plan_doc' && /todo|task|任务/i.test(`${a.artifactSubtype || ''} ${a.title || ''}`), '任务清单');
    assert.equal(todoArt.reviewState, 'draft');

    const docArt = findBy((a) => a.title === 'design-spec.md', 'design-spec.md');
    assert.equal(docArt.artifactKind, 'plan_doc', '非元文件 Markdown 应归入 plan_doc');

    // 交互预览：网页与矢量图
    const htmlArt = findBy((a) => a.title === 'widget.html', 'widget.html');
    assert.equal(htmlArt.artifactKind, 'interactive_preview', '网页应归入 interactive_preview');

    const svgArt = findBy((a) => a.title === 'diagram.svg', 'diagram.svg');
    assert.equal(svgArt.artifactKind, 'interactive_preview', '矢量图应统一归入 interactive_preview');

    // 媒体：上传截图
    const mediaArt = findBy((a) => a.artifactKind === 'media' && String(a.title || a.fileName || '').toLowerCase().includes('verify-shot.png'), 'verify-shot.png');
    assert.equal(mediaArt.reviewState, 'draft');

    // 排除规则：项目元文件 CLAUDE.md 与仅正文提及的普通源码文件 src/ref-only.js 不进入产物面板
    assert.equal(artifacts.some((a) => a.title === 'CLAUDE.md'), false, '常见项目元文件 CLAUDE.md 不应收录');
    assert.equal(artifacts.some((a) => a.title === 'ref-only.js'), false, '仅正文提及的普通源码文件 ref-only.js 不应收录');

    // 代码变更差异按需加载接口
    const fcRes = await srv.api('GET', `/api/sessions/${sess.sid}/file-changes?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(fcRes.status, 200, fcRes.text);
    const changesStr = JSON.stringify(fcRes.json);
    assert.ok(changesStr.includes('app.js'), 'file-changes 应包含已修改的 src/app.js');
    assert.ok(changesStr.includes('version = 2') || changesStr.includes('version = 1'), 'file-changes 应包含具体差异内容');
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T02 [§2/A02] PUT .../review 审阅状态全 5 态切换、404 与重启持久化恢复
// ===========================================================================
test('T02 [§2/A02] PUT .../review 全 5 态切换、不存在 404 与重启持久化恢复', async () => {
  const srv = await startIsolatedServer({ tag: 't02' });
  try {
    const ws = srv.createWorkspace('t02-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T02 审阅状态会话' });
    b.addUser('生成设计文档');
    b.addWrite(path.join(ws.cwd, 'docs', 'review-target.md'), '# Review Target\n');
    const sess = b.flush();

    const list1 = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(list1.status, 200);
    const art = list1.json.artifacts.find((a) => a.title === 'review-target.md');
    assert.ok(art, '应找到目标产物');

    // 逐态切换全 5 态
    for (const st of REVIEW_STATES) {
      const r = await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/${encodeURIComponent(art.id)}/review?projectHash=${encodeURIComponent(sess.hash)}`, { reviewState: st });
      assert.equal(r.status, 200, `切换至 ${st} 应返 200: ${r.text}`);
      assert.equal(r.json?.ok, true);
      assert.equal(r.json?.artifactId, art.id);
      assert.equal(r.json?.reviewState, st);
      assert.equal(typeof r.json?.updatedAt, 'number');
      assert.ok(Number.isFinite(r.json.updatedAt) && r.json.updatedAt > 0);
    }

    // 设为 changes_requested 并重启服务验证持久化
    const setRes = await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/${encodeURIComponent(art.id)}/review?projectHash=${encodeURIComponent(sess.hash)}`, { reviewState: 'changes_requested' });
    assert.equal(setRes.status, 200);

    // 非法审阅态与目标不存在
    const badState = await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/${encodeURIComponent(art.id)}/review?projectHash=${encodeURIComponent(sess.hash)}`, { reviewState: 'unknown_state' });
    assertErrorContract(badState, 400, 'ARTIFACT_INVALID_PARAM', srv.home, '非法 reviewState');

    const ghost = await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/file:0000000000000000/review?projectHash=${encodeURIComponent(sess.hash)}`, { reviewState: 'approved' });
    assertErrorContract(ghost, 404, 'ARTIFACT_NOT_FOUND', srv.home, '目标产物不存在');

    await srv.restart();
    const list2 = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(list2.status, 200);
    const artAfter = list2.json.artifacts.find((a) => a.id === art.id);
    assert.ok(artAfter, '重启后目标产物仍应存在');
    assert.equal(artAfter.reviewState, 'changes_requested', '重启后审阅状态必须持久化恢复');
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T03 [§2/A02] 评论草稿保存、重启恢复、双并发 409 版本冲突与 [] 清空
// ===========================================================================
test('T03 [§2/A02] 评论草稿保存、重启恢复、并发 409 版本冲突与空数组清空', async () => {
  const srv = await startIsolatedServer({ tag: 't03' });
  try {
    const ws = srv.createWorkspace('t03-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T03 评论并发会话' });
    b.addUser('创建可批注文档');
    b.addWrite(path.join(ws.cwd, 'docs', 'annotated.md'), '# Annotated\nline 2\nline 3\n');
    const sess = b.flush();

    const list1 = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    const art = list1.json.artifacts.find((a) => a.title === 'annotated.md');
    assert.ok(art);

    // 初始空态 GET & HEAD
    const head0 = await srv.api('HEAD', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(head0.status, 200);
    const get0 = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(get0.status, 200);
    assert.equal(get0.json?.ok, true);
    assert.equal(get0.json?.revision, 0);
    assert.deepEqual(get0.json?.comments, []);

    // 首次传 expectedRevision: 0 保存 2 条评论
    const c1 = makeValidComment(art.id, { id: 'c-1', comment: '第一条批注', selectedText: 'line 2', anchor: { lineStart: 2, lineEnd: 2, blockIndex: 1, selector: 'p:nth-of-type(1)' } });
    const c2 = makeValidComment(art.id, { id: 'c-2', comment: '第二条批注', selectedText: 'line 3', anchor: { lineStart: 3, lineEnd: 3 } });
    const put1 = await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`, {
      comments: [c1, c2],
      expectedRevision: 0,
    });
    assert.equal(put1.status, 200, put1.text);
    assert.equal(put1.json?.ok, true);
    assert.equal(put1.json?.revision, 1);
    assert.equal(put1.json?.count, 2);
    assert.equal(typeof put1.json?.updatedAt, 'number');

    // 列表 pendingCommentCount 同步为 2
    const listWithCount = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(listWithCount.json.artifacts.find((a) => a.id === art.id)?.pendingCommentCount, 2);

    // 重启恢复验证
    await srv.restart();
    const getAfterRestart = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(getAfterRestart.status, 200);
    assert.equal(getAfterRestart.json?.revision, 1);
    assert.equal(getAfterRestart.json?.comments?.length, 2);
    assert.deepEqual(getAfterRestart.json.comments.map((x) => x.id), ['c-1', 'c-2']);

    // 双窗口并发同传 expectedRevision: 1 -> 必有一方 200，另一方 409 且附最新 revision
    const winA = srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`, {
      comments: [c1, makeValidComment(art.id, { id: 'c-a', comment: '窗口A修改' })],
      expectedRevision: 1,
    });
    const winB = srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`, {
      comments: [c2, makeValidComment(art.id, { id: 'c-b', comment: '窗口B修改' })],
      expectedRevision: 1,
    });
    const [rA, rB] = await Promise.all([winA, winB]);
    const wins = [rA, rB].filter((r) => r.status === 200);
    const conflicts = [rA, rB].filter((r) => r.status === 409);
    assert.equal(wins.length, 1, `并发同版本写入必须恰好 1 路成功，实际 status=[${rA.status}, ${rB.status}]`);
    assert.equal(conflicts.length, 1, `并发同版本写入必须恰好 1 路返回 409，实际 status=[${rA.status}, ${rB.status}]`);
    assertErrorContract(conflicts[0], 409, 'ARTIFACT_COMMENTS_CONFLICT', srv.home, '评论并发版本冲突');
    assert.equal(conflicts[0].json?.revision, 2, '409 冲突响应须附最新 revision=2');

    // 传 [] 清空草稿
    const clr = await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`, {
      comments: [],
      expectedRevision: 2,
    });
    assert.equal(clr.status, 200, clr.text);
    assert.equal(clr.json?.revision, 3);
    assert.equal(clr.json?.count, 0);

    const listCleared = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(listCleared.json.artifacts.find((a) => a.id === art.id)?.pendingCommentCount, 0);
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T04 [§2/A06a] 评论参数校验、Unicode 码点上限、未知字段/重复 id 与 1 MiB 落盘上限
// ===========================================================================
test('T04 [§2/A06a] 评论参数校验、Unicode 码点边界、重复 id/未知字段与 413 落盘上限', async () => {
  const srv = await startIsolatedServer({ tag: 't04' });
  try {
    const ws = srv.createWorkspace('t04-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T04 评论校验会话' });
    b.addUser('创建校验文档');
    b.addWrite(path.join(ws.cwd, 'docs', 'validate.md'), '# Validate\n');
    const sess = b.flush();
    const list = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    const artId = list.json.artifacts[0].id;

    // 缺失/空/非法 projectHash -> 400
    for (const q of ['', '?projectHash=', '?projectHash=../../etc']) {
      const r = await httpRaw(srv.port, { method: 'GET', path: `/api/sessions/${sess.sid}/artifacts/comments${q}` });
      assertErrorContract(r, 400, 'ARTIFACT_INVALID_PARAM', srv.home, `非法查询 ${q}`);
    }

    const put = (body) => srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`, body);

    // 精确 Unicode 码点边界：2000 个 😀（4000 UTF-16 code units，但仅 2000 码点）应放行，2001 个应拒绝
    const okBoundary = await put({
      expectedRevision: 0,
      comments: [makeValidComment(artId, {
        id: 'a'.repeat(64),
        comment: '😀'.repeat(2000),
        selectedText: '中'.repeat(4000),
        anchor: { lineStart: 0, lineEnd: 0, blockIndex: 0, selector: 's'.repeat(256) },
      })],
    });
    assert.equal(okBoundary.status, 200, `码点边界 2000/4000/64/256 应放行: ${okBoundary.text}`);
    const curRev = okBoundary.json.revision;

    const badCases = [
      ['缺 expectedRevision', { comments: [] }],
      ['负数 expectedRevision', { expectedRevision: -1, comments: [] }],
      ['非整数 expectedRevision', { expectedRevision: 1.5, comments: [] }],
      ['未知字段', { expectedRevision: curRev, comments: [makeValidComment(artId, { extra: { evilField: 1 } })] }],
      ['重复 id', { expectedRevision: curRev, comments: [makeValidComment(artId, { id: 'dup-id' }), makeValidComment(artId, { id: 'dup-id' })] }],
      ['空 id', { expectedRevision: curRev, comments: [makeValidComment(artId, { id: '' })] }],
      ['id 超 64 码点', { expectedRevision: curRev, comments: [makeValidComment(artId, { id: 'x'.repeat(65) })] }],
      ['空白 comment', { expectedRevision: curRev, comments: [makeValidComment(artId, { comment: '   \n\t ' })] }],
      ['comment 超 2000 码点', { expectedRevision: curRev, comments: [makeValidComment(artId, { comment: '😀'.repeat(2001) })] }],
      ['selectedText 超 4000 码点', { expectedRevision: curRev, comments: [makeValidComment(artId, { selectedText: '中'.repeat(4001) })] }],
      ['lineEnd < lineStart', { expectedRevision: curRev, comments: [makeValidComment(artId, { anchor: { lineStart: 5, lineEnd: 4 } })] }],
      ['selector 超 256 字符', { expectedRevision: curRev, comments: [makeValidComment(artId, { anchor: { lineStart: 1, lineEnd: 1, selector: 's'.repeat(257) } })] }],
      ['anchor 含未知字段', { expectedRevision: curRev, comments: [makeValidComment(artId, { anchor: { lineStart: 1, lineEnd: 1, hacked: true } })] }],
      ['非法 artifactId 格式', { expectedRevision: curRev, comments: [makeValidComment('../../etc/passwd')] }],
      ['超过 100 条', { expectedRevision: curRev, comments: Array.from({ length: 101 }, (_, i) => makeValidComment(artId, { id: `n-${i}` })) }],
    ];

    for (const [label, body] of badCases) {
      const r = await put(body);
      assertErrorContract(r, 400, 'ARTIFACT_INVALID_PARAM', srv.home, label);
    }

    // 实际落盘评论 JSON > 1 MiB（单条符合 2000/4000 码点且条数 ≤ 100，请求体 < 2 MiB）-> 413 ARTIFACT_COMMENTS_TOO_LARGE
    // 62 条 × (2000×3 + 4000×3 ≈ 18KB) ≈ 1.12 MB > 1 MiB，同时 < 2 MiB HTTP 请求体上限
    const tooLargeComments = Array.from({ length: 62 }, (_, i) => makeValidComment(artId, {
      id: `big-${i}`,
      comment: '评'.repeat(2000),
      selectedText: '文'.repeat(4000),
    }));
    const payload = JSON.stringify({ expectedRevision: curRev, comments: tooLargeComments });
    const payloadBytes = Buffer.byteLength(payload, 'utf8');
    assert.ok(payloadBytes > 1024 * 1024 && payloadBytes < 2 * 1024 * 1024, `构造载荷须落在 1–2 MiB，实际 ${payloadBytes}`);
    const r413 = await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`, payload);
    assertErrorContract(r413, 413, 'ARTIFACT_COMMENTS_TOO_LARGE', srv.home, '评论落盘超 1 MiB');
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T05 [§2/A06a] 媒体上传合法 8 后缀、mediaUrl 自带编码参数与同名小写覆写
// ===========================================================================
test('T05 [§2/A06a] 媒体上传合法 8 后缀、大写转小写、mediaUrl 自带 projectHash 与同名覆写变小', async () => {
  const srv = await startIsolatedServer({ tag: 't05' });
  try {
    const ws = srv.createWorkspace('t05-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T05 媒体上传会话' });
    b.addUser('准备上传媒体');
    b.addAssistantText('ready');
    const sess = b.flush();

    const samples = [
      ['Shot_1.PNG', 'image/png', makePng(20, 12)],
      ['photo.jpg', 'image/jpeg', makeJpeg()],
      ['photo2.JPEG', 'image/jpeg', makeJpeg()],
      ['anim.gif', 'image/gif', makeGif()],
      ['pic.webp', 'image/webp', makeWebp()],
      ['modern.avif', 'image/avif', makeAvif()],
      ['clip.mp4', 'video/mp4', makeMp4()],
      ['clip2.webm', 'video/webm', makeWebm()],
    ];

    for (const [fileName, mimeType, bytes] of samples) {
      const r = await srv.uploadMedia(sess.sid, sess.hash, { fileName, mimeType, bytes });
      assert.ok([200, 201].includes(r.status), `上传 ${fileName} 应成功，实际 ${r.status}: ${r.text}`);
      assert.equal(r.json?.ok, true);
      assert.equal(r.json?.fileName, fileName.toLowerCase(), `${fileName} 应整串转小写入库`);
      assert.equal(r.json?.sizeBytes, bytes.length, `${fileName} sizeBytes 精确一致`);
      assert.ok(r.json?.artifactId, `${fileName} 应返回 artifactId`);
      const expectedPrefix = `/api/sessions/${sess.sid}/artifacts/media/${fileName.toLowerCase()}?projectHash=${encodeURIComponent(sess.hash)}`;
      assert.equal(r.json?.mediaUrl, expectedPrefix, `${fileName} mediaUrl 须自带编码 projectHash 相对路径`);
    }

    // 同名覆写更小文件：先传大图，再传小图
    const bigPng = makeSizedPng(16 * 1024);
    const smallPng = makePng(2, 2);
    const upBig = await srv.uploadMedia(sess.sid, sess.hash, { fileName: 'Replace_Me.PNG', mimeType: 'image/png', bytes: bigPng });
    assert.ok([200, 201].includes(upBig.status));
    assert.equal(upBig.json.sizeBytes, bigPng.length);

    const upSmall = await srv.uploadMedia(sess.sid, sess.hash, { fileName: 'replace_me.png', mimeType: 'image/png', bytes: smallPng });
    assert.ok([200, 201].includes(upSmall.status));
    assert.equal(upSmall.json.fileName, 'replace_me.png');
    assert.equal(upSmall.json.sizeBytes, smallPng.length, '同名覆写变小后 sizeBytes 应更新为新文件大小');

    // 读取覆写后媒体应返回小图字节且带 nosniff
    const getRes = await srv.api('GET', upSmall.json.mediaUrl);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(getRes.buf.length, smallPng.length);
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T06 [§2/A06a] 媒体上传非法文件名/保留设备名/穿越/Base64/魔数与伪造内容拒绝矩阵
// ===========================================================================
test('T06 [§2/A06a] 媒体上传非法文件名、保留设备名、穿越路径、Base64 与魔数伪造拒绝且零落地', async () => {
  const srv = await startIsolatedServer({ tag: 't06' });
  try {
    const ws = srv.createWorkspace('t06-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T06 媒体安全矩阵' });
    b.addUser('测试安全拦截');
    b.addAssistantText('ok');
    const sess = b.flush();

    const validPngB64 = makePng(4, 4).toString('base64');
    const validJpegB64 = makeJpeg().toString('base64');

    const bad400 = [
      ['前导点', { fileName: '.hidden.png', mimeType: 'image/png', contentBase64: validPngB64 }],
      ['尾部点', { fileName: 'taildot.png.', mimeType: 'image/png', contentBase64: validPngB64 }],
      ['尾部空格', { fileName: 'tailspace.png ', mimeType: 'image/png', contentBase64: validPngB64 }],
      ['超长>120字符', { fileName: `${'a'.repeat(117)}.png`, mimeType: 'image/png', contentBase64: validPngB64 }],
      ['非法符号$', { fileName: 'bad$name.png', mimeType: 'image/png', contentBase64: validPngB64 }],
      ['中文文件名', { fileName: '截图.png', mimeType: 'image/png', contentBase64: validPngB64 }],
      ['音频后缀mp3', { fileName: 'audio.mp3', mimeType: 'audio/mpeg', contentBase64: Buffer.from('ID3mock').toString('base64') }],
      ['矢量后缀svg', { fileName: 'evil.svg', mimeType: 'image/svg+xml', contentBase64: Buffer.from(makeStaticSvg()).toString('base64') }],
      ['网页后缀html', { fileName: 'evil.html', mimeType: 'text/html', contentBase64: Buffer.from('<html></html>').toString('base64') }],
      ['空 Base64', { fileName: 'empty.png', mimeType: 'image/png', contentBase64: '' }],
      ['data: 前缀', { fileName: 'dataprefix.png', mimeType: 'image/png', contentBase64: `data:image/png;base64,${validPngB64}` }],
      ['未对齐非法 Base64', { fileName: 'unaligned.png', mimeType: 'image/png', contentBase64: 'abc' }],
      ['含非法字符 Base64', { fileName: 'badb64.png', mimeType: 'image/png', contentBase64: `${validPngB64.slice(0, -2)}**` }],
      ['后缀与 MIME 不符', { fileName: 'mismatch.png', mimeType: 'image/jpeg', contentBase64: validPngB64 }],
      ['魔数与后缀不符', { fileName: 'fake-png.png', mimeType: 'image/png', contentBase64: validJpegB64 }],
      ['伪造 HTML', { fileName: 'spoof-html.png', mimeType: 'image/png', contentBase64: Buffer.from('<!doctype html><script>alert(1)</script>').toString('base64') }],
      ['伪造 SVG', { fileName: 'spoof-svg.png', mimeType: 'image/png', contentBase64: Buffer.from(makeStaticSvg('SPOOF')).toString('base64') }],
      ['伪造 XML', { fileName: 'spoof-xml.mp4', mimeType: 'video/mp4', contentBase64: Buffer.from('<?xml version="1.0"?><root/>').toString('base64') }],
    ];

    for (const [label, body] of bad400) {
      const r = await srv.api('POST', `/api/sessions/${sess.sid}/artifacts/media?projectHash=${encodeURIComponent(sess.hash)}`, body);
      assertErrorContract(r, 400, 'ARTIFACT_INVALID_PARAM', srv.home, label);
      const trimmed = body.fileName.trim().toLowerCase();
      assert.equal(findFilesByName(srv.home, trimmed).length, 0, `${label}: 磁盘不得落地非法文件 ${trimmed}`);
    }

    // 保留设备名 -> 403 ARTIFACT_FORBIDDEN
    for (const reserved of ['con.png', 'nul.png', 'PRN.PNG']) {
      const r = await srv.api('POST', `/api/sessions/${sess.sid}/artifacts/media?projectHash=${encodeURIComponent(sess.hash)}`, {
        fileName: reserved,
        mimeType: 'image/png',
        contentBase64: validPngB64,
      });
      assertErrorContract(r, [400, 403], ['ARTIFACT_INVALID_PARAM', 'ARTIFACT_FORBIDDEN'], srv.home, `保留设备名 ${reserved}`);
      assert.equal(findFilesByName(srv.home, reserved.toLowerCase()).length, 0, `保留设备名不得落地`);
    }

    // 编码穿越路径 -> 400/403
    const trav = await tcpRawHttp(
      srv.port,
      `GET /api/sessions/${sess.sid}/artifacts/media/%2e%2e%2fevil.png?projectHash=${encodeURIComponent(sess.hash)} HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.ok([400, 403].includes(trav.status), `编码穿越路径须返 400/403，实际 ${trav.status}`);
    if (trav.json) {
      assert.equal(trav.json.ok, false);
      assert.ok(['ARTIFACT_INVALID_PARAM', 'ARTIFACT_FORBIDDEN', 'LOCAL_ONLY'].includes(trav.json.code));
    }
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T07 [§2/A06b] 磁盘预置魔数不符异常媒体带 Range 读取 -> 忽略 Range 降级 200 + 三项隔离头
// ===========================================================================
test('T07 [§2/A06b] 魔数不符异常媒体带 Range 读取降级 200 application/octet-stream 与三项隔离头', async () => {
  const srv = await startIsolatedServer({ tag: 't07' });
  try {
    const ws = srv.createWorkspace('t07-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T07 魔数降级隔离' });
    b.addUser('准备测试魔数降级');
    b.addAssistantText('ok');
    const sess = b.flush();

    // 先通过合法接口上传两个媒体，定位真实落地文件后篡改为 HTML/SVG 恶意内容
    const upPng = await srv.uploadMedia(sess.sid, sess.hash, { fileName: 'corrupt-img.png', mimeType: 'image/png', bytes: makePng(8, 8) });
    const upMp4 = await srv.uploadMedia(sess.sid, sess.hash, { fileName: 'corrupt-vid.mp4', mimeType: 'video/mp4', bytes: makeMp4() });
    assert.ok([200, 201].includes(upPng.status) && [200, 201].includes(upMp4.status));

    const pngPaths = findFilesByName(srv.home, 'corrupt-img.png');
    const mp4Paths = findFilesByName(srv.home, 'corrupt-vid.mp4');
    assert.equal(pngPaths.length, 1, '应唯一定位 corrupt-img.png');
    assert.equal(mp4Paths.length, 1, '应唯一定位 corrupt-vid.mp4');

    const payload = Buffer.from('<!doctype html><html><body><script>window.__pwn=1</script></body></html>');
    fs.writeFileSync(pngPaths[0], payload);
    fs.writeFileSync(mp4Paths[0], payload);

    for (const [label, mediaUrl] of [['篡改.png', upPng.json.mediaUrl], ['篡改.mp4', upMp4.json.mediaUrl]]) {
      const r = await srv.api('GET', mediaUrl, undefined, { headers: { Range: 'bytes=0-10' } });
      assert.equal(r.status, 200, `${label}: 魔数不符须忽略 Range 返回 200，实际 ${r.status}`);
      assert.match(String(r.headers['content-type'] || ''), /^application\/octet-stream/i, `${label}: 须降级为 application/octet-stream`);
      assert.equal(r.headers['x-content-type-options'], 'nosniff', `${label}: 须带 nosniff`);
      const csp = String(r.headers['content-security-policy'] || '');
      assert.match(csp, /default-src\s+'none'/i, `${label}: CSP 须含 default-src 'none'`);
      assert.match(csp, /\bsandbox\b/i, `${label}: CSP 须含 sandbox`);
      assert.match(String(r.headers['content-disposition'] || ''), /^attachment/i, `${label}: 须带 Content-Disposition: attachment`);
      assert.equal(r.buf.length, payload.length, `${label}: 忽略 Range 应返回完整字节`);

      const hr = await srv.api('HEAD', mediaUrl, undefined, { headers: { Range: 'bytes=0-10' } });
      assert.equal(hr.status, 200, `${label} HEAD: 应返 200`);
      assert.match(String(hr.headers['content-type'] || ''), /^application\/octet-stream/i);
      assert.equal(hr.headers['x-content-type-options'], 'nosniff');
    }
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T08 [§2/A08] 正常视频 Range 206 Partial Content、416 越界与 404 不存在
// ===========================================================================
test('T08 [§2/A08] 正常 .mp4/.webm 媒体 Range 206 分片、416 越界与 404', async () => {
  const srv = await startIsolatedServer({ tag: 't08' });
  try {
    const ws = srv.createWorkspace('t08-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T08 Range 分片会话' });
    b.addUser('准备视频');
    b.addAssistantText('ok');
    const sess = b.flush();

    for (const [name, mime, bytes] of [
      ['seek.mp4', 'video/mp4', makeMp4()],
      ['seek.webm', 'video/webm', makeWebm()],
    ]) {
      const up = await srv.uploadMedia(sess.sid, sess.hash, { fileName: name, mimeType: mime, bytes });
      assert.ok([200, 201].includes(up.status));

      const r206 = await srv.api('GET', up.json.mediaUrl, undefined, { headers: { Range: 'bytes=0-63' } });
      assert.equal(r206.status, 206, `${name}: Range 0-63 须返 206，实际 ${r206.status}`);
      assert.equal(r206.headers['x-content-type-options'], 'nosniff');
      assert.equal(r206.headers['content-range'], `bytes 0-63/${bytes.length}`);
      assert.deepEqual(r206.buf, bytes.subarray(0, 64));

      const r416 = await srv.api('GET', up.json.mediaUrl, undefined, { headers: { Range: `bytes=${bytes.length + 100}-` } });
      assert.equal(r416.status, 416, `${name}: 越界 Range 须返 416，实际 ${r416.status}`);
      assert.equal(r416.headers['x-content-type-options'], 'nosniff');
    }

    const miss = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts/media/nonexistent.mp4?projectHash=${encodeURIComponent(sess.hash)}`);
    assertErrorContract(miss, 404, 'ARTIFACT_NOT_FOUND', srv.home, '不存在媒体');
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T09 [§2/A07] 配额超限 413（单文件 >16 MiB & 单会话 >100 文件）、与评论解耦及 DELETE .../storage
// ===========================================================================
test('T09 [§2/A07] 配额上限 413、审阅/评论与媒体解耦及 DELETE .../storage 清理幂等', async () => {
  const srv = await startIsolatedServer({ tag: 't09' });
  try {
    const ws = srv.createWorkspace('t09-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T09 配额与清理会话' });
    const wsFile = path.join(ws.cwd, 'docs', 'keep-me.md');
    b.addUser('创建工作区文件');
    b.addWrite(wsFile, '# Keep Workspace File\n');
    const sess = b.flush();

    const list = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    const docArt = list.json.artifacts.find((a) => a.title === 'keep-me.md');
    assert.ok(docArt);

    // 1) 单文件 > 16 MiB -> 413 ARTIFACT_QUOTA_EXCEEDED（请求体 ≈ 21.3 MiB < 24 MiB）
    const over16M = makeSizedPng(16 * 1024 * 1024 + 1024);
    const rSingle = await srv.uploadMedia(sess.sid, sess.hash, { fileName: 'over16m.png', mimeType: 'image/png', bytes: over16M });
    assertErrorContract(rSingle, 413, 'ARTIFACT_QUOTA_EXCEEDED', srv.home, '单文件超过 16 MiB');

    // 2) 写满单会话 100 个小文件，第 101 个触发 413 ARTIFACT_QUOTA_EXCEEDED
    const tiny = makePng(2, 2);
    for (let i = 0; i < 100; i += 1) {
      const up = await srv.uploadMedia(sess.sid, sess.hash, { fileName: `f-${String(i).padStart(3, '0')}.png`, mimeType: 'image/png', bytes: tiny });
      assert.ok([200, 201].includes(up.status), `第 ${i + 1} 个文件应成功: ${up.status} ${up.text}`);
    }
    const r101 = await srv.uploadMedia(sess.sid, sess.hash, { fileName: 'f-100.png', mimeType: 'image/png', bytes: tiny });
    assertErrorContract(r101, 413, 'ARTIFACT_QUOTA_EXCEEDED', srv.home, '第 101 个文件超单会话上限');

    // 3) 配额满状态下仍可正常保存审阅状态与未提交评论
    const rev = await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/${encodeURIComponent(docArt.id)}/review?projectHash=${encodeURIComponent(sess.hash)}`, { reviewState: 'approved' });
    assert.equal(rev.status, 200);
    const cmt = await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`, {
      expectedRevision: 0,
      comments: [makeValidComment(docArt.id, { id: 'keep-cmt', comment: '清理后应保留' })],
    });
    assert.equal(cmt.status, 200);

    // 4) DELETE /api/sessions/:sid/artifacts/storage 仅清理缓存媒体，保留评论与审阅状态，不影响工作区原文件
    const del = await srv.api('DELETE', `/api/sessions/${sess.sid}/artifacts/storage?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(del.status, 200, del.text);
    assert.equal(del.json?.ok, true);
    assert.equal(del.json?.deletedFiles, 100);
    assert.equal(del.json?.freedBytes, tiny.length * 100);

    const mediaGone = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts/media/f-000.png?projectHash=${encodeURIComponent(sess.hash)}`);
    assertErrorContract(mediaGone, 404, 'ARTIFACT_NOT_FOUND', srv.home, '清理后媒体应不可读');

    const cmtAfter = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(cmtAfter.json?.comments?.length, 1);
    assert.equal(cmtAfter.json.comments[0].id, 'keep-cmt');

    const listAfter = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(listAfter.json.artifacts.find((a) => a.id === docArt.id)?.reviewState, 'approved');
    assert.equal(fs.readFileSync(wsFile, 'utf8'), '# Keep Workspace File\n', '清理不得影响工作区原文件');

    // 二次清理幂等
    const del2 = await srv.api('DELETE', `/api/sessions/${sess.sid}/artifacts/storage?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(del2.status, 200);
    assert.equal(del2.json?.deletedFiles, 0);
    assert.equal(del2.json?.freedBytes, 0);
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T10 [§2] 并发媒体解码限流 429 ARTIFACT_UPLOAD_BUSY（附 Retry-After: 1）
// ===========================================================================
test('T10 [§2] 并发媒体解码稳健性与 429 ARTIFACT_UPLOAD_BUSY 限流契约（Retry-After: 1）', async () => {
  const srv = await startIsolatedServer({ tag: 't10' });
  try {
    const ws = srv.createWorkspace('t10-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T10 并发上传会话' });
    b.addUser('并发媒体压测');
    b.addAssistantText('ok');
    const sess = b.flush();

    // 10 路并发 4 MiB 合法 PNG 上传
    const chunk = makeSizedPng(4 * 1024 * 1024);
    const reqs = Array.from({ length: 10 }, (_, i) => srv.uploadMedia(sess.sid, sess.hash, {
      fileName: `conc-${i}.png`,
      mimeType: 'image/png',
      bytes: chunk,
    }));
    const results = await Promise.all(reqs);
    let hit429 = 0;
    for (const r of results) {
      assert.ok([200, 201, 429].includes(r.status), `并发上传响应只允许 200/201/429，实际 ${r.status}: ${r.text}`);
      if (r.status === 429) {
        hit429 += 1;
        assertErrorContract(r, 429, 'ARTIFACT_UPLOAD_BUSY', srv.home, '并发媒体限流');
        assert.equal(r.headers['retry-after'], '1', '429 ARTIFACT_UPLOAD_BUSY 必须附 Retry-After: 1');
      } else {
        assert.equal(r.json?.ok, true);
      }
    }
    assert.ok(results.some((r) => [200, 201].includes(r.status)), '并发上传至少应有一路成功');
    await srv.api('DELETE', `/api/sessions/${sess.sid}/artifacts/storage?projectHash=${encodeURIComponent(sess.hash)}`);
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T11 [§2/A08] 版本历史/差异（含仅 v1 请求 v2 返 404）与 POST /api/artifacts/export 边界
// ===========================================================================
test('T11 [§2/A08] 版本历史/差异 404 边界与 POST /api/artifacts/export 查询参数/受保护路径/1 MiB 校验', async () => {
  const srv = await startIsolatedServer({ tag: 't11' });
  try {
    const ws = srv.createWorkspace('t11-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T11 版本与导出会话' });
    const docPath = path.join(ws.cwd, 'docs', 'multi.md');
    b.addUser('生成多版本文档与计划');
    b.addPlan('# Plan v1\n');
    b.addWrite(docPath, '# Multi v1\nold line\n');
    b.addEdit(docPath, 'old line', 'new line');
    srv.writeDiskFile(docPath, '# Multi v1\nnew line\n');
    const sess = b.flush();

    const up = await srv.uploadMedia(sess.sid, sess.hash, { fileName: 'single.png', mimeType: 'image/png', bytes: makePng(6, 6) });
    assert.ok([200, 201].includes(up.status));

    const list = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    const multi = list.json.artifacts.find((a) => a.title === 'multi.md');
    const media = list.json.artifacts.find((a) => a.artifactKind === 'media');
    assert.ok(multi && media);

    // 多版本文件正常 200
    const v1 = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts/${encodeURIComponent(multi.id)}/versions/1?projectHash=${encodeURIComponent(sess.hash)}`);
    const v2 = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts/${encodeURIComponent(multi.id)}/versions/2?projectHash=${encodeURIComponent(sess.hash)}`);
    const diff = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts/${encodeURIComponent(multi.id)}/diff?projectHash=${encodeURIComponent(sess.hash)}&from=1&to=2`);
    assert.equal(v1.status, 200);
    assert.equal(v2.status, 200);
    assert.equal(diff.status, 200);

    // 仅 v1 分类或不支持差异的分类请求 v2 / diff -> 404
    const mediaV2 = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts/${encodeURIComponent(media.id)}/versions/2?projectHash=${encodeURIComponent(sess.hash)}`);
    assertErrorContract(mediaV2, 404, 'ARTIFACT_NOT_FOUND', srv.home, '媒体仅 v1 请求 v2');
    const mediaDiff = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts/${encodeURIComponent(media.id)}/diff?projectHash=${encodeURIComponent(sess.hash)}&from=1&to=2`);
    assertErrorContract(mediaDiff, 404, 'ARTIFACT_NOT_FOUND', srv.home, '不支持差异分类');

    // POST /api/artifacts/export：携带任意查询参数拒绝
    const expWithQuery = await srv.api('POST', '/api/artifacts/export?projectHash=abc', { content: '# Export\n', fileName: 'out.md' });
    assert.ok([400, 403].includes(expWithQuery.status), `export 带查询参数必须拒绝，实际 ${expWithQuery.status}`);

    // 禁止写入受保护配置目录 ~/.claude/plans/
    const plansTarget = path.join(srv.home, '.claude', 'plans', 'evil.md');
    const expProtected = await srv.api('POST', '/api/artifacts/export', { content: 'BAD', fileName: 'evil.md', targetPath: plansTarget });
    assert.equal(expProtected.status, 403, `写入受保护目录须返 403，实际 ${expProtected.status}`);

    // 超 1 MiB 上限
    const expBig = await srv.api('POST', '/api/artifacts/export', { content: 'x'.repeat(1024 * 1024 + 10), fileName: 'big.txt' });
    assert.equal(expBig.status, 413, `导出超 1 MiB 须返 413，实际 ${expBig.status}`);

    // 正常导出
    const expOk = await srv.api('POST', '/api/artifacts/export', { content: '# Safe Export\n', fileName: 'safe-export.md' });
    assert.equal(expOk.status, 200, expOk.text);
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T12 [§1/A08] 归档会话产物/媒体/评论/审阅保留与永久删除联动清理
// ===========================================================================
test('T12 [§1/A08] 归档会话免于过期清理且保留产物/媒体 Range 206，永久删除联动清理', async () => {
  const srv = await startIsolatedServer({ tag: 't12' });
  try {
    const ws = srv.createWorkspace('t12-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T12 归档保留会话', archived: true });
    b.addUser('生成归档文档');
    b.addWrite(path.join(ws.cwd, 'docs', 'archived-doc.md'), '# Archived Doc\n');
    const sess = b.flush();

    const vid = makeMp4();
    const up = await srv.uploadMedia(sess.sid, sess.hash, { fileName: 'archived-video.mp4', mimeType: 'video/mp4', bytes: vid });
    assert.ok([200, 201].includes(up.status));

    const list1 = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    const docArt = list1.json.artifacts.find((a) => a.title === 'archived-doc.md');
    assert.ok(docArt);

    await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/${encodeURIComponent(docArt.id)}/review?projectHash=${encodeURIComponent(sess.hash)}`, { reviewState: 'resolved' });
    await srv.api('PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`, {
      expectedRevision: 0,
      comments: [makeValidComment(docArt.id, { id: 'arch-c1', comment: '归档后仍保留' })],
    });

    // 把媒体文件 mtime 回调 40 天前并重启，验证归档会话免于 30 天过期清理
    const vidPaths = findFilesByName(srv.home, 'archived-video.mp4');
    assert.equal(vidPaths.length, 1);
    const oldTime = new Date(Date.now() - 40 * 86_400_000);
    fs.utimesSync(vidPaths[0], oldTime, oldTime);

    await srv.restart();

    const list2 = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(list2.status, 200);
    assert.equal(list2.json.artifacts.find((a) => a.id === docArt.id)?.reviewState, 'resolved');

    const cmt2 = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(cmt2.json?.comments?.length, 1);
    assert.equal(cmt2.json.comments[0].id, 'arch-c1');

    const rangeRes = await srv.api('GET', up.json.mediaUrl, undefined, { headers: { Range: 'bytes=0-31' } });
    assert.equal(rangeRes.status, 206, '归档会话超过 30 天媒体仍须完整保留并支持 Range 206');

    // 永久删除会话 -> 联动清理产物目录
    const delSess = await srv.api('DELETE', `/api/sessions/${sess.sid}?projectHash=${encodeURIComponent(sess.hash)}`);
    assert.equal(delSess.status, 200, delSess.text);

    assert.equal(findFilesByName(srv.home, 'archived-video.mp4').length, 0, '永久删除会话后产物媒体文件须被联动清理');
    const mediaAfterDel = await srv.api('GET', up.json.mediaUrl);
    assertErrorContract(mediaAfterDel, 404, 'ARTIFACT_NOT_FOUND', srv.home, '永久删除后媒体应 404');
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T13 [§2/A05] 动态托管隧道（standard & readonly-approve）白名单只读放行与全写/异常查询参数 403
// ===========================================================================
test('T13 [§2/A05] 动态托管隧道 standard 与 readonly-approve 白名单只读与全写/异常查询参数 403', async () => {
  const srv = await startIsolatedServer({ tag: 't13', enableFakeCloudflared: true });
  try {
    const ws = srv.createWorkspace('t13-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T13 动态隧道会话' });
    const docPath = path.join(ws.cwd, 'docs', 'tunnel.md');
    b.addUser('生成可对比文档');
    b.addWrite(docPath, '# Tunnel v1\na\n');
    b.addEdit(docPath, 'a\n', 'b\n');
    srv.writeDiskFile(docPath, '# Tunnel v1\nb\n');
    const sess = b.flush();

    const up = await srv.uploadMedia(sess.sid, sess.hash, { fileName: 't-shot.png', mimeType: 'image/png', bytes: makePng(8, 8) });
    assert.ok([200, 201].includes(up.status));
    const localList = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    const docArt = localList.json.artifacts.find((a) => a.title === 'tunnel.md');
    assert.ok(docArt);

    for (const profile of ['standard', 'readonly-approve']) {
      const tun = await srv.startTunnelAndLogin(profile, `r375-${profile}`);
      try {
        const encH = encodeURIComponent(sess.hash);
        const encA = encodeURIComponent(docArt.id);

        // 精确白名单单值 GET/HEAD 放行
        for (const [m, p] of [
          ['GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encH}`],
          ['HEAD', `/api/sessions/${sess.sid}/artifacts?projectHash=${encH}`],
          ['GET', `/api/sessions/${sess.sid}/file-changes?projectHash=${encH}`],
          ['HEAD', `/api/sessions/${sess.sid}/file-changes?projectHash=${encH}`],
          ['GET', `/api/sessions/${sess.sid}/artifacts/${encA}/versions/1?projectHash=${encH}`],
          ['GET', `/api/sessions/${sess.sid}/artifacts/${encA}/diff?projectHash=${encH}&from=1&to=2`],
          ['GET', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encH}`],
          ['GET', up.json.mediaUrl],
        ]) {
          const r = await httpRaw(srv.port, { method: m, path: p, headers: tun.headers() });
          assert.equal(r.status, 200, `[${profile}] 白名单只读 ${m} ${p} 须放行 200，实际 ${r.status}: ${r.text}`);
        }

        // 空段/裸键/额外键/重复键/编码变体/嵌套键 -> 一律 403
        for (const badQ of [
          `/api/sessions/${sess.sid}/artifacts?projectHash=${encH}&`,
          `/api/sessions/${sess.sid}/artifacts?projectHash`,
          `/api/sessions/${sess.sid}/artifacts?projectHash=${encH}&extra=1`,
          `/api/sessions/${sess.sid}/artifacts?projectHash=${encH}&projectHash=${encH}`,
          `/api/sessions/${sess.sid}/artifacts?%70rojectHash=${encH}`,
          `/api/sessions/${sess.sid}/artifacts?projectHash[0]=${encH}`,
        ]) {
          const r = await httpRaw(srv.port, { method: 'GET', path: badQ, headers: tun.headers() });
          assertErrorContract(r, 403, ['LOCAL_ONLY', 'TUNNEL_SCOPE_RESTRICTED'], srv.home, `[${profile}] 异常查询 ${badQ}`);
        }

        // 全部写/清理/导出操作 -> 一律 403
        for (const [m, p, body] of [
          ['PUT', `/api/sessions/${sess.sid}/artifacts/${encA}/review?projectHash=${encH}`, { reviewState: 'approved' }],
          ['PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encH}`, { expectedRevision: 0, comments: [] }],
          ['POST', `/api/sessions/${sess.sid}/artifacts/media?projectHash=${encH}`, { fileName: 'evil.png', mimeType: 'image/png', contentBase64: makePng(2, 2).toString('base64') }],
          ['DELETE', `/api/sessions/${sess.sid}/artifacts/storage?projectHash=${encH}`, undefined],
          ['POST', '/api/artifacts/export', { content: '# X', fileName: 'x.md' }],
        ]) {
          const r = await httpRaw(srv.port, { method: m, path: p, headers: tun.headers(), body });
          assertErrorContract(r, 403, ['LOCAL_ONLY', 'TUNNEL_SCOPE_RESTRICTED'], srv.home, `[${profile}] 写操作 ${m} ${p}`);
        }
      } finally {
        await srv.api('POST', '/api/tunnel/stop').catch(() => {});
      }
    }
  } finally {
    await srv.stop();
  }
});

// ===========================================================================
// T14 [§2/A05] 静态外置隧道白名单只读放行、异常查询参数与全写/清理/导出 403
// ===========================================================================
test('T14 [§2/A05] 静态外置隧道白名单只读放行、非白名单查询参数与全写/清理/导出 403', async () => {
  const srv = await startIsolatedServer({ tag: 't14' });
  try {
    const ws = srv.createWorkspace('t14-ws');
    const b = srv.createSessionBuilder(ws, { title: 'T14 静态隧道会话' });
    b.addUser('生成文档');
    b.addWrite(path.join(ws.cwd, 'docs', 'static.md'), '# Static\n');
    const sess = b.flush();
    const localList = await srv.api('GET', `/api/sessions/${sess.sid}/artifacts?projectHash=${encodeURIComponent(sess.hash)}`);
    const docArt = localList.json.artifacts[0];
    assert.ok(docArt);

    const st = await srv.enableStaticTunnelAndLogin('static-r375.example.com');
    const encH = encodeURIComponent(sess.hash);
    const encA = encodeURIComponent(docArt.id);

    const okGet = await httpRaw(srv.port, { method: 'GET', path: `/api/sessions/${sess.sid}/artifacts?projectHash=${encH}`, headers: st.headers() });
    assert.equal(okGet.status, 200, okGet.text);

    for (const badPath of [
      `/api/sessions/${sess.sid}/artifacts?projectHash=${encH}&foo=1`,
      `/api/sessions/${sess.sid}/artifacts?projectHash`,
      `/api/sessions/${sess.sid}/artifacts?projectHash=${encH}&projectHash=${encH}`,
      `/api/sessions/${sess.sid}/artifacts?projectHash[x]=${encH}`,
    ]) {
      const r = await httpRaw(srv.port, { method: 'GET', path: badPath, headers: st.headers() });
      assertErrorContract(r, 403, ['LOCAL_ONLY', 'TUNNEL_SCOPE_RESTRICTED'], srv.home, `static 异常查询 ${badPath}`);
    }

    for (const [m, p, body] of [
      ['PUT', `/api/sessions/${sess.sid}/artifacts/${encA}/review?projectHash=${encH}`, { reviewState: 'approved' }],
      ['PUT', `/api/sessions/${sess.sid}/artifacts/comments?projectHash=${encH}`, { expectedRevision: 0, comments: [] }],
      ['POST', `/api/sessions/${sess.sid}/artifacts/media?projectHash=${encH}`, { fileName: 's.png', mimeType: 'image/png', contentBase64: makePng(2, 2).toString('base64') }],
      ['DELETE', `/api/sessions/${sess.sid}/artifacts/storage?projectHash=${encH}`, undefined],
      ['POST', '/api/artifacts/export', { content: '# S', fileName: 's.md' }],
      ['POST', '/api/artifacts/export?x=1', { content: '# S', fileName: 's.md' }],
    ]) {
      const r = await httpRaw(srv.port, { method: m, path: p, headers: st.headers(), body });
      assertErrorContract(r, 403, ['LOCAL_ONLY', 'TUNNEL_SCOPE_RESTRICTED'], srv.home, `static 写操作 ${m} ${p}`);
    }
  } finally {
    await srv.stop();
  }
});
