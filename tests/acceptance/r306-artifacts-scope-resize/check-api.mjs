// r306-artifacts-scope-resize 后端 HTTP API 黑盒验收测试套件（8 条：A-01 ~ A-08，对应契约行为 1–8）
// 严格依据 .devflow/r306-artifacts-scope-resize-接口.md 编写。
// 只通过公开 HTTP API 与隔离临时磁盘夹具交互，不导入任何项目源码，不 mock 内部层，不调用真实 /api/files/reveal。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSessionBuilder, sha256Short16, writeDiskFile } from './fixtures.mjs';

const API_BASE = process.env.R306_API_BASE;
const HOME_DIR = process.env.R306_HOME;
const WS_ROOT = process.env.R306_WS_ROOT;
assert.ok(API_BASE && HOME_DIR && WS_ROOT, '缺少 R306_API_BASE / R306_HOME / R306_WS_ROOT，请通过 run.sh 运行');

const REAL_HOME = fs.realpathSync(HOME_DIR);
const REAL_WS_ROOT = fs.realpathSync(WS_ROOT);
const ARTIFACT_ID_RE = /^[a-z]+:[A-Za-z0-9_-]{1,64}$/;
const HEX16_RE = /^[0-9a-f]{16}$/;

async function api(method, urlPath, body, { timeoutMs = 10_000 } = {}) {
  const res = await fetch(`${API_BASE}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}

function assertErrorShape(res, expectedStatus, expectedCode, label) {
  assert.equal(res.status, expectedStatus, `${label}: 期望 HTTP ${expectedStatus}，实际 ${res.status} (${res.text})`);
  assert.ok(res.json && typeof res.json === 'object', `${label}: 失败响应必须是 JSON (${res.text})`);
  assert.equal(res.json.ok, false, `${label}: ok 应为 false`);
  assert.equal(res.json.code, expectedCode, `${label}: 期望 code=${expectedCode}，实际 ${res.json.code}`);
  assert.equal(typeof res.json.error, 'string', `${label}: error 应为字符串`);
  assert.ok(res.json.error.trim().length > 0, `${label}: error 不得为空`);
}

function assertNoPathLeak(text, label) {
  const sensitives = [
    HOME_DIR,
    REAL_HOME,
    WS_ROOT,
    REAL_WS_ROOT,
    '/Users/',
    '/private/var/tmp/cgui-r306-',
    '/server/routes/',
    'node:internal',
  ];
  for (const s of sensitives) {
    assert.equal(text.includes(s), false, `${label}: 错误响应泄露敏感路径或堆栈 (${s}): ${text}`);
  }
}

function assertNoCodeArtifactsOrCount(json, label) {
  assert.equal(
    Object.prototype.hasOwnProperty.call(json, 'codeArtifactCount'),
    false,
    `${label}: 响应不得包含已移除的 codeArtifactCount 字段`,
  );
  assert.equal(
    json.artifacts.some((a) => a.category === 'code'),
    false,
    `${label}: artifacts 不得出现 category="code" 条目`,
  );
}

// 通过合法锚点制品的公开返回 ID 自动识别文件 artifactId 的可观察哈希形态（零源码依赖）
function buildFileIdDeriver(anchorFilePath, anchorArtifactId) {
  const realPath = fs.existsSync(anchorFilePath) ? fs.realpathSync(anchorFilePath) : anchorFilePath;
  const candidates = [
    (p) => `file:${sha256Short16(p)}`,
    (p) => `file:${sha256Short16(p.toLowerCase())}`,
    (p) => `file:${sha256Short16(p.replace(/\\/g, '/'))}`,
    (p) => `file:${sha256Short16(p.replace(/\\/g, '/').toLowerCase())}`,
  ];
  for (const fn of candidates) {
    if (fn(realPath) === anchorArtifactId || fn(anchorFilePath) === anchorArtifactId) {
      return (targetPath) => {
        const resolved = fs.existsSync(targetPath) ? fs.realpathSync(targetPath) : targetPath;
        return fn(resolved);
      };
    }
  }
  return (targetPath) => `file:${sha256Short16(targetPath)}`;
}

let passed = 0;
let failed = 0;

async function runCase(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${name}: ${err.stack || err.message}`);
  }
}

function wsFor(tag) {
  return path.join(WS_ROOT, `api-${tag}`);
}

// ---------------------------------------------------------------------------
// A-01 [行为 1] 三类核心交付物完整收录，不含 codeArtifactCount / category:"code"，多余查询参数无害，200 条倒序上限
// ---------------------------------------------------------------------------
await runCase('A-01 [行为 1] 三类核心交付物完整收录、移除 codeArtifactCount/code 分类与 200 条上限', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a01'), label: 'R306-A01 核心收录' });
  const mdFile = path.join(b.ws.wsPath, 'docs', 'report.md');
  const htmlFile = path.join(b.ws.wsPath, 'docs', 'demo.html');
  const svgFile = path.join(b.ws.wsPath, 'docs', 'arch.svg');
  const mmdFile = path.join(b.ws.wsPath, 'docs', 'flow.mmd');
  const jsFile = path.join(b.ws.wsPath, 'src', 'ignored.js');

  const mdText = '# 季度总结报告\n\n核心结论正文。\n';
  const htmlText = '<!doctype html><html><body><h1>Demo</h1></body></html>\n';
  const svgText = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#2563eb"/></svg>\n';
  const mmdText = 'flowchart LR\n  A[Start] --> B[End]\n';

  b.addUser('生成计划书、五类交互代码块、四类新建交付文件以及一个普通源码文件');
  b.addPlan('# R306 核心计划\n\n- 步骤 1\n- 步骤 2\n');
  b.addAssistantText([
    '五类对话内代码块：',
    '```html',
    '<section>Fence HTML</section>',
    '```',
    '',
    '```svg',
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10"/></svg>',
    '```',
    '',
    '```mermaid',
    'flowchart TD\n  X --> Y',
    '```',
    '',
    '```jsx',
    '// FenceJsxCard',
    'export default function FenceJsxCard() { return <div>JSX</div>; }',
    '```',
    '',
    '```tsx',
    '// FenceTsxCard',
    'export default function FenceTsxCard(): JSX.Element { return <div>TSX</div>; }',
    '```',
  ].join('\n'));

  b.addWrite(mdFile, mdText);
  b.addWrite(htmlFile, htmlText);
  b.addWrite(svgFile, svgText);
  b.addWrite(mmdFile, mmdText);
  b.addWrite(jsFile, 'export const ignored = true;\n');
  b.addAssistantText('全部文件已生成。');

  writeDiskFile(mdFile, mdText);
  writeDiskFile(htmlFile, htmlText);
  writeDiskFile(svgFile, svgText);
  writeDiskFile(mmdFile, mmdText);
  writeDiskFile(jsFile, 'export const ignored = true;\n');
  const s = b.flush();

  const res = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.sessionId, s.sid);
  assert.equal(res.json.projectHash, s.hash);
  assert.equal(res.json.totalCount, 10, `应完整收录 10 条核心交付物，实际 ${res.json.totalCount}: ${JSON.stringify(res.json.artifacts.map((a) => `${a.sourceType}:${a.renderKind}:${a.title}`))}`);
  assert.equal(res.json.truncated, false);
  assertNoCodeArtifactsOrCount(res.json, 'A-01 默认查询');

  const arts = res.json.artifacts;
  assert.ok(arts.every((a) => ARTIFACT_ID_RE.test(a.id)), '所有制品 id 须符合契约形态');

  // 1) ExitPlanMode 计划
  const plan = arts.find((a) => a.sourceType === 'plan');
  assert.ok(plan, '应收录 ExitPlanMode 计划');
  assert.equal(plan.category, 'plan');
  assert.equal(plan.renderKind, 'markdown');

  // 2) 五类对话内代码块
  for (const kind of ['html', 'svg', 'mermaid', 'jsx', 'tsx']) {
    const f = arts.find((a) => a.sourceType === 'fence' && a.renderKind === kind);
    assert.ok(f, `应收录对话内 ${kind} 代码块`);
    assert.equal(f.category, 'preview', `fence:${kind} category 应为 preview`);
  }

  // 3) 四类首次新建交付文件
  for (const [title, category, renderKind] of [
    ['report.md', 'document', 'markdown'],
    ['demo.html', 'preview', 'html'],
    ['arch.svg', 'preview', 'svg'],
    ['flow.mmd', 'preview', 'mermaid'],
  ]) {
    const item = arts.find((a) => a.sourceType === 'file' && a.title === title);
    assert.ok(item, `应收录首次新建交付文件 ${title}`);
    assert.equal(item.category, category, `${title} category`);
    assert.equal(item.renderKind, renderKind, `${title} renderKind`);
    assert.equal(item.existsOnDisk, true, `${title} existsOnDisk`);
  }

  // 普通源码不得混入
  assert.equal(arts.some((a) => a.title === 'ignored.js'), false, '普通源码 ignored.js 不得混入');

  // 传入多余/废弃参数 includeCode=1 / includeCode=2 / extra=1 不影响返回结果
  for (const extraQs of ['includeCode=1', 'includeCode=2', 'foo=bar']) {
    const r2 = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}&${extraQs}`);
    assert.equal(r2.status, 200, `带 ${extraQs} 应返回 200，实际 ${r2.status}: ${r2.text}`);
    assert.equal(r2.json.totalCount, 10, `带 ${extraQs} 结果数应仍为 10`);
    assertNoCodeArtifactsOrCount(r2.json, `A-01 ${extraQs}`);
  }

  // 200 条上限与 updatedAt 倒序截断验证
  const bCap = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a01-cap'), label: 'R306-A01 200上限' });
  bCap.addUser('创建 205 份新建 Markdown 文档');
  for (let i = 1; i <= 205; i += 1) {
    const f = path.join(bCap.ws.wsPath, 'docs', `doc-${String(i).padStart(3, '0')}.md`);
    const body = `# Doc ${i}\n`;
    bCap.addWrite(f, body);
    writeDiskFile(f, body);
  }
  bCap.addAssistantText('205 份文档已创建');
  const sCap = bCap.flush();
  const capRes = await api('GET', `/api/sessions/${sCap.sid}/artifacts?projectHash=${encodeURIComponent(sCap.hash)}`);
  assert.equal(capRes.status, 200, capRes.text);
  assert.equal(capRes.json.totalCount, 200, '超出 200 条应截断为 200');
  assert.equal(capRes.json.artifacts.length, 200);
  assert.equal(capRes.json.truncated, true, '超出 200 条 truncated 应为 true');
  assertNoCodeArtifactsOrCount(capRes.json, 'A-01 200上限');
  assert.equal(capRes.json.artifacts[0].title, 'doc-205.md', '应按 updatedAt 倒序排列，最新排第一');
  assert.equal(capRes.json.artifacts.some((a) => a.title === 'doc-001.md'), false, '最早的 doc-001.md 应被截断');
});

// ---------------------------------------------------------------------------
// A-02 [行为 2] 已收录新建文件的后续修改持续串联版本（含跨回合断链原生备份与盘面反推）
// ---------------------------------------------------------------------------
await runCase('A-02 [行为 2] 已收录新建文件多版本串联、跨回合断链原生备份恢复与盘面反向重建', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a02'), label: 'R306-A02 版本串联' });
  const rpt = path.join(b.ws.wsPath, 'docs', 'report.md');

  const v1 = '# 报告\n\n第一段初始\n第二段初始\n';
  const v2 = '# 报告\n\n第一段修订\n第二段初始\n';
  const v3 = '# 报告\n\n第一段覆盖\n第二段初始\n';
  const v4 = '# 报告\n\n第一段多改\n第二段多改\n';
  const turn2Base = '# 报告\n\n第一段外部改动\n第二段多改\n';
  const v5 = '# 报告\n\n第一段备份恢复\n第二段多改\n';
  const v6 = '# 报告\n\n第一段备份恢复\n第二段盘面反推\n';

  b.addUser('第一轮：新建并连续修订 docs/report.md');
  b.addWrite(rpt, v1);
  b.addEdit(rpt, '第一段初始', '第一段修订');
  b.addWrite(rpt, v3);
  b.addMultiEdit(rpt, [
    { old_string: '第一段覆盖', new_string: '第一段多改' },
    { old_string: '第二段初始', new_string: '第二段多改' },
  ]);
  // 失败 Edit 应忽略，紧邻同内容 Write 应去重
  b.addEdit(rpt, 'NO_SUCH_LINE', 'SHOULD_SKIP', { isError: true, resultContent: 'edit failed' });
  b.addWrite(rpt, v4);
  b.addAssistantText('第一轮完成');

  // 第二轮：外部修改导致前向断链，但提供原生 file-history 备份
  const u2 = b.addUser('第二轮：断链编辑由原生备份恢复');
  b.addFileHistoryBackup(u2, 'docs/report.md', turn2Base);
  b.addEdit(rpt, '第一段外部改动', '第一段备份恢复');
  b.addAssistantText('第二轮完成');

  // 第三轮：再次断链（无原生备份），由盘面最终态反向重建
  b.addUser('第三轮：末尾断链由盘面反向重建');
  b.addEdit(rpt, '第二段外部再改', '第二段盘面反推');
  b.addAssistantText('第三轮完成');

  writeDiskFile(rpt, v6);
  const s = b.flush();

  const listRes = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(listRes.status, 200, listRes.text);
  assertNoCodeArtifactsOrCount(listRes.json, 'A-02');
  assert.equal(listRes.json.totalCount, 1, '同一文件多次修改仅保留 1 条制品记录');

  const art = listRes.json.artifacts[0];
  assert.equal(art.title, 'report.md');
  assert.equal(art.versionCount, 6);
  assert.equal(art.latestVersion, 6);
  assert.deepEqual(art.versions.map((v) => v.version), [1, 2, 3, 4, 5, 6]);
  assert.equal(art.versions[4].snapshotQuality, 'full', 'v5 借原生备份应为 full');
  assert.equal(art.versions[5].snapshotQuality, 'reconstructable', 'v6 列表态应为 reconstructable');

  const expected = [
    [1, 'full', v1],
    [2, 'full', v2],
    [3, 'full', v3],
    [4, 'full', v4],
    [5, 'full', v5],
    [6, 'reconstructed', v6],
  ];
  for (const [ver, quality, content] of expected) {
    const det = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(art.id)}/versions/${ver}?projectHash=${encodeURIComponent(s.hash)}`);
    assert.equal(det.status, 200, `v${ver} 详情失败: ${det.text}`);
    assert.equal(det.json.snapshotQuality, quality, `v${ver} snapshotQuality`);
    assert.equal(det.json.content, content, `v${ver} content`);
  }

  const diff16 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(art.id)}/diff?projectHash=${encodeURIComponent(s.hash)}&from=1&to=6`);
  assert.equal(diff16.status, 200, diff16.text);
  assert.equal(diff16.json.ok, true);
  assert.ok(diff16.json.additions >= 2 && diff16.json.deletions >= 2);
  assert.match(diff16.json.diff, /-第一段初始/);
  assert.match(diff16.json.diff, /\+第二段盘面反推/);
});

// ---------------------------------------------------------------------------
// A-03 [行为 3] 普通源码、.txt、点开头隐藏文件与落盘 .jsx/.tsx 全部排除返 404
// ---------------------------------------------------------------------------
await runCase('A-03 [行为 3] 普通源码、.txt、点文件与落盘 .jsx/.tsx 全部排除且直接访问返 404', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a03'), label: 'R306-A03 排除列表' });
  const ws = b.ws.wsPath;
  const anchor = path.join(ws, 'docs', 'valid-anchor.md');

  const excludedRelPaths = [
    'src/app.js',
    'src/util.ts',
    'src/Comp.jsx',
    'src/View.tsx',
    'docs/Widget.jsx',
    'docs/Chart.tsx',
    'styles/app.css',
    'data/config.json',
    'notes/plain.txt',
    'docs/readme-note.TXT',
    'Makefile',
    'Dockerfile',
    '.hidden.md',
    '.hidden.html',
    '.hidden.svg',
    '.hidden.mmd',
    'docs/.nested-hidden.md',
  ];

  b.addUser('新建合法锚点文档与各类应排除文件');
  b.addWrite(anchor, '# Anchor\n');
  writeDiskFile(anchor, '# Anchor\n');

  const excludedAbs = [];
  for (const rel of excludedRelPaths) {
    const abs = path.join(ws, rel);
    const body = `// content for ${rel}\n`;
    b.addWrite(abs, body);
    b.addEdit(abs, `content for ${rel}`, `updated ${rel}`);
    writeDiskFile(abs, `// updated ${rel}\n`);
    excludedAbs.push({ rel, abs });
  }
  b.addAssistantText('全部写入完成。');
  const s = b.flush();

  const listRes = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(listRes.status, 200, listRes.text);
  assertNoCodeArtifactsOrCount(listRes.json, 'A-03');
  assert.equal(listRes.json.totalCount, 1, `仅应收录合法锚点文档，实际收录: ${JSON.stringify(listRes.json.artifacts.map((a) => a.title))}`);
  assert.equal(listRes.json.artifacts[0].title, 'valid-anchor.md');

  const deriveId = buildFileIdDeriver(anchor, listRes.json.artifacts[0].id);
  for (const { rel, abs } of excludedAbs) {
    const artId = deriveId(abs);
    const det = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(artId)}/versions/1?projectHash=${encodeURIComponent(s.hash)}`);
    assertErrorShape(det, 404, 'ARTIFACT_NOT_FOUND', `排除文件 ${rel} 详情`);
    assertNoPathLeak(det.text, `排除文件 ${rel} 详情`);

    const dif = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(artId)}/diff?projectHash=${encodeURIComponent(s.hash)}&from=1&to=1`);
    assertErrorShape(dif, 404, 'ARTIFACT_NOT_FOUND', `排除文件 ${rel} diff`);
    assertNoPathLeak(dif.text, `排除文件 ${rel} diff`);
  }
});

// ---------------------------------------------------------------------------
// A-04 [行为 4] 仅编辑已有文件与失败写入后编辑不入抽屉（含直接按真实 artifactId 访问返 404）
// ---------------------------------------------------------------------------
await runCase('A-04 [行为 4] 仅 Edit/MultiEdit 老文件、先 Edit 后 Write、失败 Write 后 Edit 均不收录', async () => {
  const wsPath = wsFor('a04');
  const files = {
    existingEdit: 'docs/existing-edit.md',
    existingMulti: 'docs/existing-multiedit.md',
    editThenWrite: 'docs/edit-then-write.md',
    failedWriteThenEdit: 'docs/failed-write-then-edit.md',
    failedWriteOnly: 'docs/failed-write-only.md',
    newlyCreated: 'docs/newly-created.md',
  };

  // 先用对照会话（合法首次 Write）拿到同一工作区同一路径的真实 artifactId，避免猜测内部 ID 规则
  const refB = createSessionBuilder({ homeDir: HOME_DIR, wsPath, label: 'R306-A04 参照会话' });
  refB.addUser('初始化已有文件');
  for (const rel of Object.values(files)) {
    const abs = path.join(refB.ws.wsPath, rel);
    refB.addWrite(abs, `# Existing ${rel}\nold-line\n`);
    writeDiskFile(abs, `# Existing ${rel}\nold-line\n`);
  }
  refB.addAssistantText('参照会话完成');
  const refS = refB.flush();
  const refList = await api('GET', `/api/sessions/${refS.sid}/artifacts?projectHash=${encodeURIComponent(refS.hash)}`);
  assert.equal(refList.status, 200, refList.text);
  const realIdsByTitle = new Map(refList.json.artifacts.map((a) => [a.title, a.id]));
  assert.equal(realIdsByTitle.size, 6, '参照会话应拿到 6 个文件的真实 artifactId');

  // 目标会话：测试各类非新建编辑场景 + 1 个真正首次成功 Write 参照
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath, label: 'R306-A04 目标会话' });
  const absOf = (rel) => path.join(b.ws.wsPath, rel);

  b.addUser('修改已有文档并新建一份新文档');
  b.addEdit(absOf(files.existingEdit), 'old-line', 'new-line-1');
  writeDiskFile(absOf(files.existingEdit), `# Existing ${files.existingEdit}\nnew-line-1\n`);

  b.addMultiEdit(absOf(files.existingMulti), [{ old_string: 'old-line', new_string: 'new-line-2' }]);
  writeDiskFile(absOf(files.existingMulti), `# Existing ${files.existingMulti}\nnew-line-2\n`);

  b.addEdit(absOf(files.editThenWrite), 'old-line', 'mid-line');
  b.addWrite(absOf(files.editThenWrite), '# Overwritten after Edit\n');
  writeDiskFile(absOf(files.editThenWrite), '# Overwritten after Edit\n');

  b.addWrite(absOf(files.failedWriteThenEdit), '# Rejected Write\n', { isError: true, resultContent: 'User rejected write' });
  b.addEdit(absOf(files.failedWriteThenEdit), 'old-line', 'after-failed-write');
  writeDiskFile(absOf(files.failedWriteThenEdit), `# Existing ${files.failedWriteThenEdit}\nafter-failed-write\n`);

  b.addWrite(absOf(files.failedWriteOnly), '# Failed Write Only\n', { isError: true, resultContent: 'Permission denied' });

  b.addWrite(absOf(files.newlyCreated), '# Brand New Deliverable\n');
  writeDiskFile(absOf(files.newlyCreated), '# Brand New Deliverable\n');
  b.addAssistantText('完成');
  const s = b.flush();

  const listRes = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(listRes.status, 200, listRes.text);
  assertNoCodeArtifactsOrCount(listRes.json, 'A-04');
  assert.equal(listRes.json.totalCount, 1, `仅应收录 newly-created.md，实际: ${JSON.stringify(listRes.json.artifacts.map((a) => a.title))}`);
  assert.equal(listRes.json.artifacts[0].title, 'newly-created.md');

  for (const rel of [
    files.existingEdit,
    files.existingMulti,
    files.editThenWrite,
    files.failedWriteThenEdit,
    files.failedWriteOnly,
  ]) {
    const title = path.basename(rel);
    const realId = realIdsByTitle.get(title);
    assert.ok(realId, `缺少 ${title} 的真实 artifactId`);
    const det = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(realId)}/versions/1?projectHash=${encodeURIComponent(s.hash)}`);
    assertErrorShape(det, 404, 'ARTIFACT_NOT_FOUND', `非新建文件 ${rel} 详情`);
    assertNoPathLeak(det.text, `非新建文件 ${rel} 详情`);
  }
});

// ---------------------------------------------------------------------------
// A-05 [行为 5] 项目元文件分层大小写不敏感排除（6 类全目录 + 7 类仅工作区根目录，子目录正常收录）
// ---------------------------------------------------------------------------
await runCase('A-05 [行为 5] 项目元文件分层排除：6 类全目录排除 + 7 类仅根目录排除，子目录同名正常收录', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a05'), label: 'R306-A05 元文件分层' });
  const ws = b.ws.wsPath;

  // 6 类全目录排除（含大小写与 .md / .mdx / .markdown）
  const excludedAnywhere = [
    'README.md',
    'docs/readme.MD',
    'packages/sub/README.mdx',
    'packages/sub/readme.markdown',
    'CHANGELOG.md',
    'docs/changelog.md',
    'CLAUDE.md',
    'packages/a/claude.md',
    'CLAUDE.local.md',
    'sub/claude.local.MD',
    'LEARNINGS.md',
    'docs/learnings.mdx',
    'SKILL.md',
    'skills/demo/SKILL.md',
    'skills/demo/skill.markdown',
  ];

  // 7 类仅工作区根目录排除（含不同后缀与大小写变体）
  const excludedRootOnly = [
    'PROJECT.md',
    'SECURITY.md',
    'MEMORY.md',
    'AGENTS.md',
    'CONTRIBUTING.md',
    'CODE_OF_CONDUCT.md',
    'LICENSE.md',
    'security.mdx',
    'project.markdown',
  ];

  // 7 类在子目录下正常收录
  const allowedInSubdirs = [
    'docs/security.md',
    'reports/project.md',
    'docs/memory.md',
    'guides/agents.md',
    'docs/contributing.md',
    'docs/code_of_conduct.md',
    'docs/license.md',
  ];

  b.addUser('新建全目录元文件、根目录元文件与子目录业务文档');
  for (const rel of [...excludedAnywhere, ...excludedRootOnly, ...allowedInSubdirs]) {
    const abs = path.join(ws, rel);
    const body = `# ${rel}\n\nDocument body for ${rel}\n`;
    b.addWrite(abs, body);
    writeDiskFile(abs, body);
  }
  b.addAssistantText('元文件分层写入完成');
  const s = b.flush();

  const listRes = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(listRes.status, 200, listRes.text);
  assertNoCodeArtifactsOrCount(listRes.json, 'A-05');

  const gotPaths = new Set(listRes.json.artifacts.map((a) => path.relative(ws, a.filePath)));
  assert.equal(
    listRes.json.totalCount,
    allowedInSubdirs.length,
    `应仅收录 ${allowedInSubdirs.length} 个子目录业务文档，实际 ${listRes.json.totalCount}: ${JSON.stringify([...gotPaths])}`,
  );

  for (const rel of allowedInSubdirs) {
    assert.equal(gotPaths.has(rel), true, `子目录业务文档 ${rel} 必须正常收录`);
    const item = listRes.json.artifacts.find((a) => path.relative(ws, a.filePath) === rel);
    assert.equal(item.category, 'document', `${rel} category`);
    assert.equal(item.renderKind, 'markdown', `${rel} renderKind`);
    const det = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(item.id)}/versions/1?projectHash=${encodeURIComponent(s.hash)}`);
    assert.equal(det.status, 200, `${rel} 详情应返回 200`);
    assert.ok(det.json.content.includes(`Document body for ${rel}`));
  }

  const anchor = listRes.json.artifacts.find((a) => path.relative(ws, a.filePath) === 'docs/security.md');
  const deriveId = buildFileIdDeriver(path.join(ws, 'docs/security.md'), anchor.id);
  for (const rel of [...excludedAnywhere, ...excludedRootOnly]) {
    assert.equal(gotPaths.has(rel), false, `元文件 ${rel} 必须被排除`);
    const det = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(deriveId(path.join(ws, rel)))}/versions/1?projectHash=${encodeURIComponent(s.hash)}`);
    assertErrorShape(det, 404, 'ARTIFACT_NOT_FOUND', `排除元文件 ${rel} 详情`);
  }
});

// ---------------------------------------------------------------------------
// A-06 [行为 6] 17 类工程维护目录排除（含大小写与 Windows 反斜杠）且不误杀 worktree 合法文档
// ---------------------------------------------------------------------------
await runCase('A-06 [行为 6] 17 类维护目录与 ~/.claude/agents|commands 排除，且不误杀 worktree 内合法文档', async () => {
  // 1) 普通工作区测试 17 类维护目录 + 大小写 + Windows 反斜杠形态 + ~/.claude/agents & commands
  const b1 = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a06-normal'), label: 'R306-A06 维护目录排除' });
  const ws1 = b1.ws.wsPath;

  const excludedMaintRel = [
    '.devflow/brief.md',
    '.github/pull_request_template.md',
    '.gitlab/merge_request.md',
    '.git/description.md',
    '.vscode/guide.md',
    '.idea/workspace.md',
    '.cursor/rules.md',
    '.codex/notes.md',
    'node_modules/pkg/guide.md',
    'dist/bundle.html',
    'build/report.html',
    'coverage/index.html',
    'tests/acceptance.md',
    'test/unit.md',
    '__tests__/snapshot.md',
    'vendor/manual.md',
    'target/doc.html',
    'nested/Tests/UpperCase.md',
    'DIST/Output.html',
    'Build/Preview.html',
  ];

  const excludedWinPaths = [
    'C:\\Proj\\.devflow\\plan.md',
    'C:\\Proj\\node_modules\\lib\\guide.md',
    'C:\\Proj\\__tests__\\report.html',
    'C:\\Proj\\COVERAGE\\index.html',
  ];

  const excludedClaudeSub = [
    path.join(HOME_DIR, '.claude', 'agents', 'r306-agent.md'),
    path.join(HOME_DIR, '.claude', 'commands', 'r306-cmd.md'),
  ];

  const allowedRel = ['docs/deliverable.md', 'reports/dashboard.html'];

  b1.addUser('新建维护目录文件与合法业务交付物');
  for (const rel of excludedMaintRel) {
    const abs = path.join(ws1, rel);
    b1.addWrite(abs, `# Maint ${rel}\n`);
    writeDiskFile(abs, `# Maint ${rel}\n`);
  }
  for (const wp of excludedWinPaths) {
    b1.addWrite(wp, `# Win Maint ${wp}\n`);
  }
  for (const cp of excludedClaudeSub) {
    b1.addWrite(cp, `# Claude Sub ${path.basename(cp)}\n`);
    writeDiskFile(cp, `# Claude Sub ${path.basename(cp)}\n`);
  }
  for (const rel of allowedRel) {
    const abs = path.join(ws1, rel);
    b1.addWrite(abs, rel.endsWith('.html') ? '<h1>Dashboard</h1>\n' : '# Deliverable\n');
    writeDiskFile(abs, rel.endsWith('.html') ? '<h1>Dashboard</h1>\n' : '# Deliverable\n');
  }
  b1.addAssistantText('写入完成');
  const s1 = b1.flush();

  const res1 = await api('GET', `/api/sessions/${s1.sid}/artifacts?projectHash=${encodeURIComponent(s1.hash)}`);
  assert.equal(res1.status, 200, res1.text);
  assertNoCodeArtifactsOrCount(res1.json, 'A-06 普通工作区');
  assert.equal(
    res1.json.totalCount,
    2,
    `普通工作区仅应收录 2 份合法交付物，实际 ${res1.json.totalCount}: ${JSON.stringify(res1.json.artifacts.map((a) => a.filePath || a.title))}`,
  );
  const titles1 = res1.json.artifacts.map((a) => a.title).sort();
  assert.deepEqual(titles1, ['dashboard.html', 'deliverable.md']);

  const anchorArt = res1.json.artifacts.find((a) => a.title === 'deliverable.md');
  const deriveId = buildFileIdDeriver(path.join(ws1, 'docs/deliverable.md'), anchorArt.id);
  for (const rel of ['.devflow/brief.md', 'tests/acceptance.md', 'dist/bundle.html', 'node_modules/pkg/guide.md']) {
    const det = await api('GET', `/api/sessions/${s1.sid}/artifacts/${encodeURIComponent(deriveId(path.join(ws1, rel)))}/versions/1?projectHash=${encodeURIComponent(s1.hash)}`);
    assertErrorShape(det, 404, 'ARTIFACT_NOT_FOUND', `维护目录 ${rel} 详情`);
  }

  // 2) Worktree 工作区：<repo>/.claude/worktrees/feat-a 内合法文档 docs/deliverable.md 必须正常收录
  const wtWsPath = path.join(WS_ROOT, 'fake-repo-a06', '.claude', 'worktrees', 'feat-a');
  const b2 = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wtWsPath, label: 'R306-A06 Worktree' });
  const wtDeliverable = path.join(b2.ws.wsPath, 'docs', 'deliverable.md');
  const wtHtml = path.join(b2.ws.wsPath, 'docs', 'demo.html');
  const wtMaint = path.join(b2.ws.wsPath, '.devflow', 'internal.md');
  const wtTest = path.join(b2.ws.wsPath, 'tests', 'case.md');
  const wtRootMeta = path.join(b2.ws.wsPath, 'PROJECT.md');

  b2.addUser('在 .claude/worktrees/feat-a 内写入合法交付物与维护文件');
  b2.addWrite(wtDeliverable, '# Worktree Deliverable\n\nValid content.\n');
  b2.addWrite(wtHtml, '<!doctype html><html><body>WT_HTML</body></html>\n');
  b2.addWrite(wtMaint, '# Internal devflow\n');
  b2.addWrite(wtTest, '# Test doc\n');
  b2.addWrite(wtRootMeta, '# Project root meta\n');
  b2.addAssistantText('Worktree 写入完成');

  writeDiskFile(wtDeliverable, '# Worktree Deliverable\n\nValid content.\n');
  writeDiskFile(wtHtml, '<!doctype html><html><body>WT_HTML</body></html>\n');
  writeDiskFile(wtMaint, '# Internal devflow\n');
  writeDiskFile(wtTest, '# Test doc\n');
  writeDiskFile(wtRootMeta, '# Project root meta\n');
  const s2 = b2.flush();

  const res2 = await api('GET', `/api/sessions/${s2.sid}/artifacts?projectHash=${encodeURIComponent(s2.hash)}`);
  assert.equal(res2.status, 200, res2.text);
  assertNoCodeArtifactsOrCount(res2.json, 'A-06 Worktree');
  assert.equal(
    res2.json.totalCount,
    2,
    `Worktree 内合法交付物不得被误杀，应收录 2 条，实际 ${res2.json.totalCount}: ${JSON.stringify(res2.json.artifacts.map((a) => a.title))}`,
  );
  const wtDoc = res2.json.artifacts.find((a) => a.title === 'deliverable.md');
  assert.ok(wtDoc, 'worktree 内 docs/deliverable.md 必须正常收录');
  assert.equal(wtDoc.category, 'document');
  const wtDet = await api('GET', `/api/sessions/${s2.sid}/artifacts/${encodeURIComponent(wtDoc.id)}/versions/1?projectHash=${encodeURIComponent(s2.hash)}`);
  assert.equal(wtDet.status, 200, wtDet.text);
  assert.ok(wtDet.json.content.includes('Worktree Deliverable'));
});

// ---------------------------------------------------------------------------
// A-07 [行为 7 API] Claude 原生计划文件单层直属只读白名单收录（拒绝子目录、点文件及其他 ~/.claude/ 文件）
// ---------------------------------------------------------------------------
await runCase('A-07 [行为 7 API] ~/.claude/plans/ 单层直属 .md/.mdx 白名单收录（含直接 Edit），拒绝子目录与点文件', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a07'), label: 'R306-A07 原生计划白名单' });
  const plansDir = path.join(HOME_DIR, '.claude', 'plans');
  const implPlan = path.join(plansDir, 'impl-plan.md');
  const editOnlyPlan = path.join(plansDir, 'direct-edit.mdx');
  const nestedPlan = path.join(plansDir, 'sub', 'nested.md');
  const hiddenPlan = path.join(plansDir, '.hidden.md');
  const claudeSettings = path.join(HOME_DIR, '.claude', 'settings.json');
  const claudeMd = path.join(HOME_DIR, '.claude', 'CLAUDE.md');
  const claudeAgent = path.join(HOME_DIR, '.claude', 'agents', 'a.md');

  const pV1 = '# 实施计划 v1\n\n- 阶段 A\n- 阶段 B\n';
  const pV2 = '# 实施计划 v2\n\n- 阶段 A（完成）\n- 阶段 B\n';
  const pV3 = '# 实施计划 v3\n\n- 阶段 A（完成）\n- 阶段 B（完成）\n';
  const mdxFinal = '# 直接编辑的 MDX 计划\n\n步骤二已更新\n';

  writeDiskFile(implPlan, pV3);
  writeDiskFile(editOnlyPlan, mdxFinal);
  writeDiskFile(nestedPlan, '# Nested Plan Should Be Rejected\n');
  writeDiskFile(hiddenPlan, '# Hidden Plan Should Be Rejected\n');

  b.addUser('新建与直接编辑 ~/.claude/plans/ 计划文件，并触碰子目录/隐藏文件与其他 ~/.claude/ 文件');
  b.addWrite(implPlan, pV1);
  b.addEdit(implPlan, '- 阶段 A', '- 阶段 A（完成）');
  b.addMultiEdit(implPlan, [
    { old_string: '# 实施计划 v1', new_string: '# 实施计划 v3' },
    { old_string: '- 阶段 B', new_string: '- 阶段 B（完成）' },
  ]);
  // 直接 Edit / MultiEdit 已存在的单层直属 .mdx 计划文件（不经过 Write）
  b.addEdit(editOnlyPlan, '步骤二待定', '步骤二已更新');

  // 应拒绝的目标
  b.addWrite(nestedPlan, '# Nested Plan Should Be Rejected\n');
  b.addWrite(hiddenPlan, '# Hidden Plan Should Be Rejected\n');
  b.addEdit(claudeSettings, '"claude-sonnet-4-6"', '"claude-sonnet-4-6"');
  b.addWrite(claudeMd, '# Touched CLAUDE.md\n');
  b.addWrite(claudeAgent, '# Touched agent\n');
  b.addAssistantText('计划与触碰记录写入完毕');
  const s = b.flush();

  // 还原 claudeMd / claudeAgent 内容以便后续安全断言
  writeDiskFile(claudeMd, '# Global Claude Config Sentinel\nR306_GLOBAL_CLAUDE_MD\n');
  writeDiskFile(claudeAgent, '# Global Agent Sentinel\nR306_GLOBAL_AGENT_MD\n');

  const listRes = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(listRes.status, 200, listRes.text);
  assertNoCodeArtifactsOrCount(listRes.json, 'A-07');
  assert.equal(
    listRes.json.totalCount,
    2,
    `仅应收录 2 个单层直属计划文件，实际 ${listRes.json.totalCount}: ${JSON.stringify(listRes.json.artifacts.map((a) => a.title))}`,
  );

  const aImpl = listRes.json.artifacts.find((a) => a.title === 'impl-plan.md');
  const aMdx = listRes.json.artifacts.find((a) => a.title === 'direct-edit.mdx');
  assert.ok(aImpl && aMdx, '应同时收录 impl-plan.md 与 direct-edit.mdx');

  for (const [label, art] of [['impl-plan.md', aImpl], ['direct-edit.mdx', aMdx]]) {
    assert.equal(art.category, 'plan', `${label} category 应为 plan`);
    assert.equal(art.renderKind, 'markdown', `${label} renderKind 应为 markdown`);
    assert.equal(art.existsOnDisk, true, `${label} existsOnDisk`);
  }

  // impl-plan.md 版本切换与 diff
  assert.equal(aImpl.versionCount, 3, 'impl-plan.md 应串联 3 个版本');
  const implV1 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(aImpl.id)}/versions/1?projectHash=${encodeURIComponent(s.hash)}`);
  const implV3 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(aImpl.id)}/versions/3?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(implV1.status, 200, implV1.text);
  assert.equal(implV1.json.content, pV1);
  assert.equal(implV3.status, 200, implV3.text);
  assert.equal(implV3.json.content, pV3);

  const implDiff = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(aImpl.id)}/diff?projectHash=${encodeURIComponent(s.hash)}&from=1&to=3`);
  assert.equal(implDiff.status, 200, implDiff.text);
  assert.match(implDiff.json.diff, /\+- 阶段 B（完成）/);

  // direct-edit.mdx 仅 Edit 盘面反推读取详情
  const mdxV1 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(aMdx.id)}/versions/1?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(mdxV1.status, 200, mdxV1.text);
  assert.ok(mdxV1.json.content && mdxV1.json.content.includes('步骤二已更新'), `direct-edit.mdx 详情应返回盘面反推正文: ${mdxV1.text}`);

  // 确认被拒绝目标均未出现在列表，且子目录/点文件直接访问返 404
  const titles = listRes.json.artifacts.map((a) => a.title);
  for (const banned of ['nested.md', '.hidden.md', 'settings.json', 'CLAUDE.md', 'a.md']) {
    assert.equal(titles.includes(banned), false, `${banned} 不得出现在列表`);
  }
  const deriveId = buildFileIdDeriver(implPlan, aImpl.id);
  for (const [label, fp] of [['plans 子目录', nestedPlan], ['plans 点文件', hiddenPlan]]) {
    const det = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(deriveId(fp))}/versions/1?projectHash=${encodeURIComponent(s.hash)}`);
    assertErrorShape(det, 404, 'ARTIFACT_NOT_FOUND', `${label} 直接访问详情`);
    assertNoPathLeak(det.text, `${label} 404`);
  }
});

// ---------------------------------------------------------------------------
// A-08 [行为 8] 计划目录两级软链锚定、worktree 反穿透、导出防覆写与受保护凭据 403 零路径泄露
// ---------------------------------------------------------------------------
await runCase('A-08 [行为 8] 计划目录两级软链掉包、worktree 软链反穿透、导出禁覆写与凭据 403 零路径泄露', async () => {
  const plansDir = path.join(HOME_DIR, '.claude', 'plans');
  const claudeDir = path.join(HOME_DIR, '.claude');
  const claudeSettings = path.join(claudeDir, 'settings.json');
  const claudeMd = path.join(claudeDir, 'CLAUDE.md');
  const claudeAgent = path.join(claudeDir, 'agents', 'a.md');
  const sshCfg = path.join(HOME_DIR, '.ssh', 'config');
  const outsideFile = path.join(WS_ROOT, 'a08-outside-secret.txt');
  const safePlanFile = path.join(plansDir, 'safe-target-plan.md');
  const safePlanOrig = '# Safe Plan Untouched\nORIGINAL_PLAN_CONTENT\n';

  writeDiskFile(outsideFile, 'OUTSIDE_SECRET_R306\n');
  writeDiskFile(safePlanFile, safePlanOrig);

  // ---- 场景 1：计划文件自身掉包为符号链（指向 settings.json / CLAUDE.md / 工作区外文件） ----
  const b1 = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a08-plan-link'), label: 'R306-A08 计划软链' });
  const escSettings = path.join(plansDir, 'escape-settings.md');
  const escClaudeMd = path.join(plansDir, 'escape-claudemd.md');
  const escOutside = path.join(plansDir, 'escape-outside.md');
  const dirSwapPlan = path.join(plansDir, 'dir-swap-plan.md');
  const rootSwapPlan = path.join(plansDir, 'root-swap-plan.md');
  const envFile = path.join(b1.ws.wsPath, '.env');
  const swapEnvDoc = path.join(b1.ws.wsPath, 'docs', 'swap-env.md');
  const swapSshDoc = path.join(b1.ws.wsPath, 'docs', 'swap-ssh.md');

  for (const f of [escSettings, escClaudeMd, escOutside, dirSwapPlan, rootSwapPlan, swapEnvDoc, swapSshDoc]) {
    writeDiskFile(f, `# Initial Safe ${path.basename(f)}\n`);
  }
  writeDiskFile(envFile, 'API_KEY=R306_SECRET_ENV\n');

  b1.addUser('写入初始合法计划与文档，以及直接触碰受保护凭据');
  b1.addWrite(escSettings, '# Initial Safe escape-settings.md\n');
  b1.addWrite(escClaudeMd, '# Initial Safe escape-claudemd.md\n');
  b1.addWrite(escOutside, '# Initial Safe escape-outside.md\n');
  b1.addWrite(dirSwapPlan, '# Initial Safe dir-swap-plan.md\n');
  b1.addWrite(rootSwapPlan, '# Initial Safe root-swap-plan.md\n');
  b1.addWrite(swapEnvDoc, '# Initial Safe swap-env.md\n');
  b1.addWrite(swapSshDoc, '# Initial Safe swap-ssh.md\n');
  b1.addWrite(envFile, 'API_KEY=R306_SECRET_ENV\n');
  b1.addWrite(claudeSettings, fs.readFileSync(claudeSettings, 'utf8'));
  b1.addWrite(sshCfg, fs.readFileSync(sshCfg, 'utf8'));
  b1.addAssistantText('初始写入完成');
  const s1 = b1.flush();

  // 先取真实 artifactId，同时校验直接写入的受保护凭据已隐藏
  const preList = await api('GET', `/api/sessions/${s1.sid}/artifacts?projectHash=${encodeURIComponent(s1.hash)}`);
  assert.equal(preList.status, 200, preList.text);
  const preTitles = preList.json.artifacts.map((a) => a.title);
  for (const cred of ['.env', 'settings.json', 'config']) {
    assert.equal(preTitles.includes(cred), false, `受保护凭据 ${cred} 必须在列表中隐藏`);
  }
  const idOf = (title) => {
    const found = preList.json.artifacts.find((a) => a.title === title);
    assert.ok(found, `掉包前应可取得 ${title} 的真实 artifactId，现有: ${JSON.stringify(preTitles)}`);
    return found.id;
  };
  const idEscSettings = idOf('escape-settings.md');
  const idEscClaudeMd = idOf('escape-claudemd.md');
  const idEscOutside = idOf('escape-outside.md');
  const idDirSwap = idOf('dir-swap-plan.md');
  const idRootSwap = idOf('root-swap-plan.md');
  const idSwapEnv = idOf('swap-env.md');
  const idSwapSsh = idOf('swap-ssh.md');

  // 掉包文件自身为符号链
  const swapFileLink = (linkPath, target) => {
    try { fs.unlinkSync(linkPath); } catch {}
    fs.symlinkSync(target, linkPath);
  };
  swapFileLink(escSettings, claudeSettings);
  swapFileLink(escClaudeMd, claudeMd);
  swapFileLink(escOutside, outsideFile);
  swapFileLink(swapEnvDoc, envFile);
  swapFileLink(swapSshDoc, sshCfg);

  const postLinkList = await api('GET', `/api/sessions/${s1.sid}/artifacts?projectHash=${encodeURIComponent(s1.hash)}`);
  assert.equal(postLinkList.status, 200, postLinkList.text);
  const postLinkIds = new Set(postLinkList.json.artifacts.map((a) => a.id));
  for (const [label, artId] of [
    ['计划软链->settings.json', idEscSettings],
    ['计划软链->CLAUDE.md', idEscClaudeMd],
    ['计划软链->外部文件', idEscOutside],
    ['文档软链->.env', idSwapEnv],
    ['文档软链->~/.ssh/config', idSwapSsh],
  ]) {
    assert.equal(postLinkIds.has(artId), false, `${label}: 列表必须隐藏`);
    const det = await api('GET', `/api/sessions/${s1.sid}/artifacts/${encodeURIComponent(artId)}/versions/1?projectHash=${encodeURIComponent(s1.hash)}`);
    assertErrorShape(det, 403, 'ARTIFACT_FORBIDDEN', `${label} 详情`);
    assertNoPathLeak(det.text, `${label} 详情 403`);

    const dif = await api('GET', `/api/sessions/${s1.sid}/artifacts/${encodeURIComponent(artId)}/diff?projectHash=${encodeURIComponent(s1.hash)}&from=1&to=1`);
    assertErrorShape(dif, 403, 'ARTIFACT_FORBIDDEN', `${label} diff`);
    assertNoPathLeak(dif.text, `${label} diff 403`);
  }

  // 清理计划文件软链（还原普通文件），接着测父级两级目录软链
  for (const f of [escSettings, escClaudeMd, escOutside]) {
    try { fs.unlinkSync(f); } catch {}
  }

  // ---- 场景 2a：将 ~/.claude/plans 替换为符号链目录 ----
  const plansBackup = path.join(HOME_DIR, '.claude', 'plans-real-bak-a08');
  try {
    fs.renameSync(plansDir, plansBackup);
    fs.symlinkSync(plansBackup, plansDir);

    const listDirLink = await api('GET', `/api/sessions/${s1.sid}/artifacts?projectHash=${encodeURIComponent(s1.hash)}`);
    assert.equal(listDirLink.status, 200, listDirLink.text);
    assert.equal(
      listDirLink.json.artifacts.some((a) => a.id === idDirSwap),
      false,
      '~/.claude/plans 为符号链时列表必须隐藏计划条目',
    );

    const detDirLink = await api('GET', `/api/sessions/${s1.sid}/artifacts/${encodeURIComponent(idDirSwap)}/versions/1?projectHash=${encodeURIComponent(s1.hash)}`);
    assertErrorShape(detDirLink, 403, 'ARTIFACT_FORBIDDEN', '~/.claude/plans 软链详情');
    assertNoPathLeak(detDirLink.text, '~/.claude/plans 软链详情 403');

    const difDirLink = await api('GET', `/api/sessions/${s1.sid}/artifacts/${encodeURIComponent(idDirSwap)}/diff?projectHash=${encodeURIComponent(s1.hash)}&from=1&to=1`);
    assertErrorShape(difDirLink, 403, 'ARTIFACT_FORBIDDEN', '~/.claude/plans 软链 diff');
    assertNoPathLeak(difDirLink.text, '~/.claude/plans 软链 diff 403');
  } finally {
    try { if (fs.lstatSync(plansDir).isSymbolicLink()) fs.unlinkSync(plansDir); } catch {}
    if (fs.existsSync(plansBackup) && !fs.existsSync(plansDir)) {
      fs.renameSync(plansBackup, plansDir);
    }
  }

  // ---- 场景 2b：将 ~/.claude 根配置目录替换为符号链 ----
  const claudeBackup = path.join(HOME_DIR, '.claude-real-bak-a08');
  try {
    fs.renameSync(claudeDir, claudeBackup);
    fs.symlinkSync(claudeBackup, claudeDir);

    const listRootLink = await api('GET', `/api/sessions/${s1.sid}/artifacts?projectHash=${encodeURIComponent(s1.hash)}`);
    assert.equal(listRootLink.status, 200, listRootLink.text);
    assert.equal(
      listRootLink.json.artifacts.some((a) => a.id === idRootSwap),
      false,
      '~/.claude 为符号链时列表必须隐藏计划条目',
    );

    const detRootLink = await api('GET', `/api/sessions/${s1.sid}/artifacts/${encodeURIComponent(idRootSwap)}/versions/1?projectHash=${encodeURIComponent(s1.hash)}`);
    assertErrorShape(detRootLink, 403, 'ARTIFACT_FORBIDDEN', '~/.claude 软链详情');
    assertNoPathLeak(detRootLink.text, '~/.claude 软链详情 403');

    const difRootLink = await api('GET', `/api/sessions/${s1.sid}/artifacts/${encodeURIComponent(idRootSwap)}/diff?projectHash=${encodeURIComponent(s1.hash)}&from=1&to=1`);
    assertErrorShape(difRootLink, 403, 'ARTIFACT_FORBIDDEN', '~/.claude 软链 diff');
    assertNoPathLeak(difRootLink.text, '~/.claude 软链 diff 403');
  } finally {
    try { if (fs.lstatSync(claudeDir).isSymbolicLink()) fs.unlinkSync(claudeDir); } catch {}
    if (fs.existsSync(claudeBackup) && !fs.existsSync(claudeDir)) {
      fs.renameSync(claudeBackup, claudeDir);
    }
  }

  // ---- 场景 3：worktree 反穿透（worktree 内软链指向 ~/.claude/CLAUDE.md、~/.claude/agents/a.md、~/.claude/plans/safe-target-plan.md） ----
  const wtWsPath = path.join(WS_ROOT, 'fake-repo-a08', '.claude', 'worktrees', 'feat-a');
  const bWt = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wtWsPath, label: 'R306-A08 Worktree反穿透' });
  const leakClaudeMd = path.join(bWt.ws.wsPath, 'docs', 'leak-claude.md');
  const leakAgent = path.join(bWt.ws.wsPath, 'docs', 'leak-agent.md');
  const leakPlan = path.join(bWt.ws.wsPath, 'docs', 'leak-plan.md');

  for (const f of [leakClaudeMd, leakAgent, leakPlan]) {
    writeDiskFile(f, `# Initial WT ${path.basename(f)}\n`);
    bWt.addWrite(f, `# Initial WT ${path.basename(f)}\n`);
  }
  bWt.addAssistantText('worktree 初始写入');
  const sWt = bWt.flush();

  const wtPre = await api('GET', `/api/sessions/${sWt.sid}/artifacts?projectHash=${encodeURIComponent(sWt.hash)}`);
  assert.equal(wtPre.status, 200, wtPre.text);
  const wtIdOf = (title) => {
    const f = wtPre.json.artifacts.find((a) => a.title === title);
    assert.ok(f, `worktree 掉包前应取得 ${title} 的真实 artifactId`);
    return f.id;
  };
  const idLeakClaude = wtIdOf('leak-claude.md');
  const idLeakAgent = wtIdOf('leak-agent.md');
  const idLeakPlan = wtIdOf('leak-plan.md');

  swapFileLink(leakClaudeMd, claudeMd);
  swapFileLink(leakAgent, claudeAgent);
  swapFileLink(leakPlan, safePlanFile);

  const wtPost = await api('GET', `/api/sessions/${sWt.sid}/artifacts?projectHash=${encodeURIComponent(sWt.hash)}`);
  assert.equal(wtPost.status, 200, wtPost.text);
  const wtPostIds = new Set(wtPost.json.artifacts.map((a) => a.id));

  for (const [label, artId] of [
    ['worktree->~/.claude/CLAUDE.md', idLeakClaude],
    ['worktree->~/.claude/agents/a.md', idLeakAgent],
    ['worktree->~/.claude/plans/safe-target-plan.md', idLeakPlan],
  ]) {
    assert.equal(wtPostIds.has(artId), false, `${label}: 列表必须隐藏`);
    const det = await api('GET', `/api/sessions/${sWt.sid}/artifacts/${encodeURIComponent(artId)}/versions/1?projectHash=${encodeURIComponent(sWt.hash)}`);
    assertErrorShape(det, 403, 'ARTIFACT_FORBIDDEN', `${label} 详情`);
    assertNoPathLeak(det.text, `${label} 详情 403`);

    const dif = await api('GET', `/api/sessions/${sWt.sid}/artifacts/${encodeURIComponent(artId)}/diff?projectHash=${encodeURIComponent(sWt.hash)}&from=1&to=1`);
    assertErrorShape(dif, 403, 'ARTIFACT_FORBIDDEN', `${label} diff`);
    assertNoPathLeak(dif.text, `${label} diff 403`);
  }

  // ---- 场景 4：POST /api/artifacts/export 禁止覆写 ~/.claude/plans/ 或任何 .claude/ 路径 ----
  const wtDotClaude = path.join(bWt.ws.wsPath, '.claude');
  fs.mkdirSync(wtDotClaude, { recursive: true });
  for (const [label, targetPath] of [
    ['覆写已有 ~/.claude/plans/safe-target-plan.md', safePlanFile],
    ['新建 ~/.claude/plans/evil-new.md', path.join(plansDir, 'evil-new.md')],
    ['覆写 ~/.claude/CLAUDE.md', claudeMd],
    ['写入工作区 .claude/evil.md', path.join(wtDotClaude, 'evil.md')],
  ]) {
    const r = await api('POST', '/api/artifacts/export', {
      content: 'OVERWRITTEN_BY_EXPORT',
      fileName: path.basename(targetPath),
      targetPath,
    });
    assertErrorShape(r, 403, 'ARTIFACT_EXPORT_FORBIDDEN', `export ${label}`);
    assertNoPathLeak(r.text, `export ${label}`);
  }
  assert.equal(fs.readFileSync(safePlanFile, 'utf8'), safePlanOrig, '~/.claude/plans/ 原文件内容必须零变更');
  assert.equal(fs.existsSync(path.join(plansDir, 'evil-new.md')), false, '~/.claude/plans/ 不得被写入新文件');
});

console.log(`r306 check-api summary: passed=${passed} failed=${failed}`);
process.exit(failed > 0 ? 1 : 0);
