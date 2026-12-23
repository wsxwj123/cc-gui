// r303-artifacts-drawer 后端 HTTP API 黑盒验收测试套件（12 条：A-01 ~ A-12）
// 严格依据 .devflow/r303-artifacts-drawer-BRIEF.md 与 .devflow/r303-artifacts-drawer-INTERFACE.md 编写。
// 只通过公开 HTTP API 与隔离临时磁盘夹具交互，不导入任何项目源码，不 mock 内部层。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createSessionBuilder, sha256Short16, writeDiskFile } from './fixtures.mjs';

const API_BASE = process.env.R303_API_BASE;
const HOME_DIR = process.env.R303_HOME;
const WS_ROOT = process.env.R303_WS_ROOT;
assert.ok(API_BASE && HOME_DIR && WS_ROOT, '缺少 R303_API_BASE / R303_HOME / R303_WS_ROOT，请通过 run.sh 运行');

const ARTIFACT_ID_RE = /^[a-z]+:[A-Za-z0-9_-]{1,64}$/;
const HEX16_RE = /^[0-9a-f]{16}$/;
const collectedErrorResponses = [];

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
  if (res.status >= 400) {
    collectedErrorResponses.push({ method, urlPath, status: res.status, text, json });
  }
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
  for (const sensitive of [HOME_DIR, WS_ROOT, '/Users/', '/private/var/tmp/cgui-r303-', '/server/routes/', 'node:internal']) {
    assert.equal(text.includes(sensitive), false, `${label}: 错误响应泄露敏感路径或堆栈 (${sensitive}): ${text}`);
  }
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
// A-01 [B-01(a)] 落盘文件多版本串联：Write/Edit/MultiEdit、失败过滤、紧邻去重、保留回滚版与正/反/同版 Diff
// ---------------------------------------------------------------------------
await runCase('A-01 [B-01(a)] 落盘文件多版本串联、失败过滤、紧邻去重、回滚保留与双向/同版 Diff', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a01'), label: 'A01 多版本串联' });
  const specPath = path.join(b.ws.wsPath, 'docs', 'spec.md');

  const v1Text = '# 架构设计\n\n第一节初始内容\n第二节旧内容\n';
  const v2Text = '# 架构设计\n\n第一节修订内容\n第二节旧内容\n';
  const v3Text = '# 架构设计\n\n第一节最终内容\n第二节新内容\n';
  const v4Text = v1Text; // 回滚与 v1 相同内容

  b.addUser('第一轮：创建设计文档');
  b.addWrite(specPath, v1Text);
  b.addAssistantText('已创建 spec.md');

  b.addUser('第二轮：Edit 与 MultiEdit 并含一次失败 Edit 和紧邻重复 Write');
  b.addEdit(specPath, '第一节初始内容', '第一节修订内容');
  b.addMultiEdit(specPath, [
    { old_string: '第二节旧内容', new_string: '第二节新内容' },
    { old_string: '第一节修订内容', new_string: '第一节最终内容' },
  ]);
  b.addEdit(specPath, '不存在片段', '不应生效', { isError: true, resultContent: 'Edit failed' });
  b.addWrite(specPath, v3Text); // 紧邻与 v3 内容相同，应去重跳过
  b.addAssistantText('完成两轮修订');

  b.addUser('第三轮：回滚至 v1 内容');
  b.addWrite(specPath, v4Text);
  b.addAssistantText('已回滚至初始内容');

  writeDiskFile(specPath, v4Text);
  const s = b.flush();

  const listRes = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(listRes.status, 200, listRes.text);
  assert.equal(listRes.json.ok, true);
  assert.equal(listRes.json.sessionId, s.sid);
  assert.equal(listRes.json.projectHash, s.hash);
  assert.equal(listRes.json.totalCount, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(listRes.json, 'codeArtifactCount'), false, '新契约不再返回 codeArtifactCount');
  assert.equal(listRes.json.truncated, false);
  assert.equal(listRes.json.artifacts.length, 1);

  const art = listRes.json.artifacts[0];
  assert.match(art.id, ARTIFACT_ID_RE, `artifactId 格式不符: ${art.id}`);
  assert.equal(art.sourceType, 'file');
  assert.equal(art.category, 'document');
  assert.equal(art.renderKind, 'markdown');
  assert.equal(art.title, 'spec.md');
  assert.equal(art.latestVersion, 4);
  assert.equal(art.versionCount, 4);
  assert.equal(art.versionsTruncated, false);
  assert.equal(art.existsOnDisk, true);
  assert.deepEqual(art.versions.map((v) => v.version), [1, 2, 3, 4]);
  assert.deepEqual(art.versions.map((v) => v.op), ['write', 'edit', 'multiedit', 'write']);

  const expectedTexts = [v1Text, v2Text, v3Text, v4Text];
  art.versions.forEach((v, idx) => {
    assert.equal(Object.prototype.hasOwnProperty.call(v, 'content'), false, '列表接口不得内联 content');
    assert.equal(v.snapshotQuality, 'full', `v${idx + 1} snapshotQuality`);
    assert.match(v.contentHash, HEX16_RE, `v${idx + 1} contentHash 格式`);
    assert.equal(v.contentHash, sha256Short16(expectedTexts[idx]), `v${idx + 1} contentHash 摘要`);
    assert.equal(v.byteLength, Buffer.byteLength(expectedTexts[idx], 'utf8'), `v${idx + 1} byteLength`);
  });
  assert.equal(art.versions[3].contentHash, art.versions[0].contentHash, 'v4 回滚版摘要应等于 v1');
  assert.notEqual(art.versions[3].contentHash, art.versions[2].contentHash, 'v4 摘要应异于 v3');

  // 逐版详情校验
  for (const ver of [1, 2, 3, 4]) {
    const det = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(art.id)}/versions/${ver}?projectHash=${encodeURIComponent(s.hash)}`);
    assert.equal(det.status, 200, `v${ver} 详情失败: ${det.text}`);
    assert.equal(det.json.ok, true);
    assert.equal(det.json.version, ver);
    assert.equal(det.json.latestVersion, 4);
    assert.equal(det.json.snapshotQuality, 'full');
    assert.equal(det.json.content, expectedTexts[ver - 1], `v${ver} 详情正文`);
    assert.equal(det.json.truncated, false);
    assert.equal(det.json.oversized, false);
  }

  // 双向与同版 Diff 校验
  const d13 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(art.id)}/diff?projectHash=${encodeURIComponent(s.hash)}&from=1&to=3`);
  assert.equal(d13.status, 200, d13.text);
  assert.equal(d13.json.ok, true);
  assert.equal(d13.json.fromVersion, 1);
  assert.equal(d13.json.toVersion, 3);
  assert.equal(d13.json.degraded, false);
  assert.ok(d13.json.additions >= 2 && d13.json.deletions >= 2, `1->3 应有至少 2 行增删: ${JSON.stringify(d13.json)}`);
  assert.match(d13.json.diff, /-第一节初始内容/);
  assert.match(d13.json.diff, /\+第一节最终内容/);

  const d31 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(art.id)}/diff?projectHash=${encodeURIComponent(s.hash)}&from=3&to=1`);
  assert.equal(d31.status, 200, d31.text);
  assert.equal(d31.json.fromVersion, 3);
  assert.equal(d31.json.toVersion, 1);
  assert.equal(d31.json.additions, d13.json.deletions, '反向 diff additions 应等于正向 deletions');
  assert.equal(d31.json.deletions, d13.json.additions, '反向 diff deletions 应等于正向 additions');
  assert.match(d31.json.diff, /-第一节最终内容/);
  assert.match(d31.json.diff, /\+第一节初始内容/);

  const d22 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(art.id)}/diff?projectHash=${encodeURIComponent(s.hash)}&from=2&to=2`);
  assert.equal(d22.status, 200, d22.text);
  assert.equal(d22.json.fromVersion, 2);
  assert.equal(d22.json.toVersion, 2);
  assert.equal(d22.json.diff, '');
  assert.equal(d22.json.additions, 0);
  assert.equal(d22.json.deletions, 0);
  assert.equal(d22.json.degraded, false);
});

// ---------------------------------------------------------------------------
// A-02 [B-01(b)] 普通源码不挤出核心制品、200 条上限截断与单制品 >100 版保留最新 100 版（按 r306 契约同步）
// ---------------------------------------------------------------------------
await runCase('A-02 [B-01(b)] 210 个源码文件不入抽屉不挤出核心制品、200 条截断上限与单制品 100 版截断', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a02'), label: 'A02 配额与版本上限' });
  const rpt1 = path.join(b.ws.wsPath, 'docs', 'report-1.md');
  const rpt2 = path.join(b.ws.wsPath, 'docs', 'report-2.md');

  // 核心制品故意放在更早时间戳，验证核心制品完整收录且源码文件被排除不挤出
  b.addUser('生成计划与两份报告');
  b.addPlan('# 核心计划书\n\n- 阶段 1');
  for (let v = 1; v <= 105; v += 1) {
    b.addWrite(rpt1, `# Report 1\n\nRevision ${v}\n`);
  }
  b.addWrite(rpt2, '# Report 2\n\nFinal body\n');
  writeDiskFile(rpt1, '# Report 1\n\nRevision 105\n');
  writeDiskFile(rpt2, '# Report 2\n\nFinal body\n');
  b.addAssistantText('核心文档已完成');

  b.addUser('批量修改 210 个代码模块');
  for (let i = 1; i <= 210; i += 1) {
    const f = path.join(b.ws.wsPath, 'src', `mod-${String(i).padStart(3, '0')}.js`);
    const content = `export const mod${i} = ${i};\n`;
    b.addWrite(f, content);
    writeDiskFile(f, content);
  }
  b.addAssistantText('210 个代码文件已写入');
  const s = b.flush();

  const coreOnly = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(coreOnly.status, 200, coreOnly.text);
  assert.equal(coreOnly.json.totalCount, 3, '普通源码排除后应完整返回 3 条核心制品');
  assert.equal(Object.prototype.hasOwnProperty.call(coreOnly.json, 'codeArtifactCount'), false, '不再返回 codeArtifactCount');
  assert.equal(coreOnly.json.artifacts.some((a) => a.category === 'code'), false, '绝不出现 category=code');
  assert.equal(coreOnly.json.truncated, false);
  const coreTitles = coreOnly.json.artifacts.map((a) => a.title);
  assert.ok(coreOnly.json.artifacts.some((a) => a.id === 'plan:session'), '应包含 plan:session');
  assert.ok(coreTitles.includes('report-1.md') && coreTitles.includes('report-2.md'), `缺少报告: ${JSON.stringify(coreTitles)}`);

  const r1 = coreOnly.json.artifacts.find((a) => a.title === 'report-1.md');
  assert.equal(r1.versionsTruncated, true, '超过 100 版时 versionsTruncated 应为 true');
  assert.equal(r1.versions.length, 100, '应仅保留最新 100 个版本');
  assert.equal(r1.latestVersion, 105);
  assert.equal(r1.versions[0].version, 6, '保留的最早版本应为 v6');
  assert.equal(r1.versions[99].version, 105, '保留的最新版本应为 v105');

  // 验证 205 个合法新建文档触及 200 条上限按 updatedAt 倒序截断
  const bCap = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a02-cap'), label: 'A02 200上限' });
  bCap.addUser('批量新建 205 份文档');
  for (let i = 1; i <= 205; i += 1) {
    const f = path.join(bCap.ws.wsPath, 'docs', `batch-${String(i).padStart(3, '0')}.md`);
    const content = `# Batch ${i}\n`;
    bCap.addWrite(f, content);
    writeDiskFile(f, content);
  }
  bCap.addAssistantText('205 份文档写入完成');
  const sCap = bCap.flush();
  const capRes = await api('GET', `/api/sessions/${sCap.sid}/artifacts?projectHash=${encodeURIComponent(sCap.hash)}`);
  assert.equal(capRes.status, 200, capRes.text);
  assert.equal(capRes.json.totalCount, 200, '超出 200 条应截断至 200 条');
  assert.equal(capRes.json.artifacts.length, 200);
  assert.equal(capRes.json.truncated, true);
  assert.equal(capRes.json.artifacts[0].title, 'batch-205.md', '应按 updatedAt 倒序保留最新 200 条');
});

// ---------------------------------------------------------------------------
// A-03 [B-02(a)] 三层快照重建：原生 file-history 备份重建与同回合断链禁误用初备份（按 r306 新建收录契约同步）
// ---------------------------------------------------------------------------
await runCase('A-03 [B-02(a)] 跨回合断链原生备份还原 full，同回合先改后断链不误用初备份', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a03'), label: 'A03 原生备份重建' });
  const fFirst = path.join(b.ws.wsPath, 'docs', 'backup-first.md');
  const fNext = path.join(b.ws.wsPath, 'docs', 'backup-next-turn.md');
  const fSame = path.join(b.ws.wsPath, 'docs', 'same-turn-break.md');

  // 回合 1：先以成功 Write 建立三份交付文档，满足 r306 首次新建收录契约；其中 fNext 紧接着发生断链删除编辑（patch-only）
  b.addUser('第一轮：新建三份文档');
  b.addWrite(fFirst, '# Backup First Init\ninit-line\n');
  b.addWrite(fNext, '# Next Turn Init\ninit-next\n');
  b.addEdit(fNext, 'delete-me', '');
  b.addWrite(fSame, '# Same Turn Init\ninit-same\n');
  b.addAssistantText('第一轮完成');

  // 回合 2：故意不写盘（证明重建完全来自原生 file-history 备份而非磁盘）
  // 1) fFirst：跨回合断链 Edit，但回合 2 初存在原生备份 -> 还原 full
  // 2) fNext：前版已断链 patch-only，新回合首改借回合 2 原生备份 -> 恢复 full
  // 3) fSame：回合 2 初有原生备份 alpha\nbeta\ngamma\n，第 1 次 Edit 借初备份成功恢复 full，第 2 次 Edit 失配断链，第 3 次 Edit 不得误用回合初备份
  const u2 = b.addUser('第二轮跨回合断链编辑三份文档');
  b.addFileHistoryBackup(u2, 'docs/backup-first.md', '# Backup First\nline-old\nline-keep\n');
  b.addFileHistoryBackup(u2, 'docs/backup-next-turn.md', '# Turn2 Base\nold-t2\nkeep-t2\n');
  b.addFileHistoryBackup(u2, 'docs/same-turn-break.md', 'alpha\nbeta\ngamma\n');

  b.addEdit(fFirst, 'line-old', 'line-new');
  b.addEdit(fNext, 'old-t2', 'new-t2');
  b.addEdit(fSame, 'alpha', 'ALPHA');
  b.addEdit(fSame, 'NEVER_EXISTED_TOKEN', 'BROKEN');
  b.addEdit(fSame, 'beta', 'BETA');
  b.addAssistantText('第二轮完成');

  const s = b.flush();
  const listRes = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(listRes.status, 200, listRes.text);

  const byTitle = (t) => listRes.json.artifacts.find((a) => a.title === t);
  const aFirst = byTitle('backup-first.md');
  const aNext = byTitle('backup-next-turn.md');
  const aSame = byTitle('same-turn-break.md');
  assert.ok(aFirst && aNext && aSame, `三份文档均应出现: ${JSON.stringify(listRes.json.artifacts.map((a) => a.title))}`);

  // 1) fFirst v2: 跨回合断链借原生备份还原 full
  assert.equal(aFirst.versions[1].snapshotQuality, 'full');
  const dFirst = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(aFirst.id)}/versions/2?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(dFirst.status, 200, dFirst.text);
  assert.equal(dFirst.json.snapshotQuality, 'full');
  assert.equal(dFirst.json.content, '# Backup First\nline-new\nline-keep\n');

  // 2) fNext v2: patch-only, v3: full（借回合 2 原生备份恢复）
  assert.equal(aNext.versions[1].snapshotQuality, 'patch-only');
  assert.equal(aNext.versions[2].snapshotQuality, 'full');
  const dNext3 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(aNext.id)}/versions/3?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(dNext3.status, 200, dNext3.text);
  assert.equal(dNext3.json.snapshotQuality, 'full');
  assert.equal(dNext3.json.content, '# Turn2 Base\nnew-t2\nkeep-t2\n');

  // 3) fSame: v2=full（借回合 2 初备份）, v3/v4 均为 patch-only，绝不误用回合初备份拼出含旧 alpha 的文本
  assert.equal(aSame.versions[1].snapshotQuality, 'full');
  assert.equal(aSame.versions[2].snapshotQuality, 'patch-only');
  assert.equal(aSame.versions[3].snapshotQuality, 'patch-only');
  const dSame2 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(aSame.id)}/versions/2?projectHash=${encodeURIComponent(s.hash)}`);
  const dSame4 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(aSame.id)}/versions/4?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(dSame2.json.content, 'alpha\nbeta\ngamma\n'.replace('alpha', 'ALPHA'));
  assert.equal(dSame4.status, 200, dSame4.text);
  assert.equal(dSame4.json.snapshotQuality, 'patch-only');
  assert.equal(dSame4.json.content, null, '同回合先改后断链的后续 Edit 不得误用回合初备份');
});

// ---------------------------------------------------------------------------
// A-04 [B-02(b)(c)] 末尾纯编辑段盘面逆推（不污染前 full 版）与 7 类不可逆边界降级 + 422 diff
// ---------------------------------------------------------------------------
await runCase('A-04 [B-02(b)(c)] 盘面逆推 reconstructed（不污染前 full）与不可逆降级 patch-only / 422', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a04'), label: 'A04 盘面逆推与降级' });
  const fMix = path.join(b.ws.wsPath, 'docs', 'reconstruct-mixed.md');
  const fEmptyOld = path.join(b.ws.wsPath, 'docs', 'irrev-empty-old.md');
  const fDelete = path.join(b.ws.wsPath, 'docs', 'irrev-delete.md');
  const fRepAll = path.join(b.ws.wsPath, 'docs', 'irrev-replace-all.md');
  const fMissing = path.join(b.ws.wsPath, 'docs', 'irrev-missing-disk.md');
  const fFollowW = path.join(b.ws.wsPath, 'docs', 'irrev-followed-write.md');
  const fNonUniq = path.join(b.ws.wsPath, 'docs', 'irrev-non-unique.md');
  const fMultiBad = path.join(b.ws.wsPath, 'docs', 'irrev-multiedit-bad.md');

  // 1) reconstruct-mixed.md: v1 Write(full), v2 Edit(断链), v3 Edit -> 磁盘存 v3 最终态
  b.addUser('生成混合重建样本');
  b.addWrite(fMix, 'Header\nRow1-v1\nRow2-v1\n');
  b.addEdit(fMix, 'Row1-ext', 'Row1-v2');
  b.addEdit(fMix, 'Row2-v1', 'Row2-v3');
  writeDiskFile(fMix, 'Header\nRow1-v2\nRow2-v3\n');

  // 2) 5 类静态不可逆（先 Write 满足新建收录契约，再经前向断链触发静态不可逆，列表必须直接收敛为 patch-only）
  b.addWrite(fEmptyOld, 'init-v1\n');
  b.addEdit(fEmptyOld, 'break-chain', 'broken');
  b.addEdit(fEmptyOld, '', 'appended-line\n');
  writeDiskFile(fEmptyOld, 'base\nappended-line\n');

  b.addWrite(fDelete, 'init-del\n');
  b.addEdit(fDelete, 'gone-v1', '');
  b.addEdit(fDelete, 'gone-v2', '');
  b.addEdit(fDelete, 'gone-v3', '');
  writeDiskFile(fDelete, 'remaining\n');

  b.addWrite(fRepAll, 'init-rep\n');
  b.addEdit(fRepAll, 'foo', 'bar', { replaceAll: true });
  writeDiskFile(fRepAll, 'bar bar\n');

  b.addWrite(fMissing, 'init-miss\n');
  b.addEdit(fMissing, 'old-line', 'new-line'); // 故意不落盘

  b.addWrite(fFollowW, 'init-fw\n');
  b.addEdit(fFollowW, 'before-w', 'after-edit');
  b.addWrite(fFollowW, '# Overwritten by Write\n');
  writeDiskFile(fFollowW, '# Overwritten by Write\n');

  // 3) 非唯一匹配 & MultiEdit 部分失配
  b.addWrite(fNonUniq, 'dup\ndup\n');
  b.addEdit(fNonUniq, 'dup', 'once');
  writeDiskFile(fNonUniq, 'once\nonce\n');

  b.addWrite(fMultiBad, 'aaa\nbbb\n');
  b.addMultiEdit(fMultiBad, [
    { old_string: 'aaa', new_string: 'AAA' },
    { old_string: 'NOT_FOUND', new_string: 'BBB' },
  ]);
  writeDiskFile(fMultiBad, 'AAA\nbbb\n');

  b.addAssistantText('已构造全部重建与降级用例');
  const s = b.flush();

  const listRes = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(listRes.status, 200, listRes.text);
  const byTitle = (t) => listRes.json.artifacts.find((a) => a.title === t);

  // 验证 reconstruct-mixed.md
  const mix = byTitle('reconstruct-mixed.md');
  assert.ok(mix, '应包含 reconstruct-mixed.md');
  assert.equal(mix.versions[0].snapshotQuality, 'full');
  assert.match(mix.versions[0].contentHash, HEX16_RE);
  assert.equal(mix.versions[1].snapshotQuality, 'reconstructable');
  assert.equal(mix.versions[1].contentHash, null);
  assert.equal(mix.versions[1].byteLength, null);
  assert.equal(mix.versions[2].snapshotQuality, 'reconstructable');
  assert.equal(mix.versions[2].contentHash, null);

  const mixV1 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(mix.id)}/versions/1?projectHash=${encodeURIComponent(s.hash)}`);
  const mixV2 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(mix.id)}/versions/2?projectHash=${encodeURIComponent(s.hash)}`);
  const mixV3 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(mix.id)}/versions/3?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(mixV1.json.snapshotQuality, 'full');
  assert.equal(mixV1.json.content, 'Header\nRow1-v1\nRow2-v1\n', '盘面反推不得污染前面既有 full 版');
  assert.equal(mixV2.json.snapshotQuality, 'reconstructed');
  assert.equal(mixV2.json.content, 'Header\nRow1-v2\nRow2-v1\n');
  assert.equal(mixV3.json.snapshotQuality, 'reconstructed');
  assert.equal(mixV3.json.content, 'Header\nRow1-v2\nRow2-v3\n');

  // 验证 5 类静态不可逆：列表直接收敛 patch-only，详情 content===null 且有非空 diffFromPrev
  for (const [title, verIdx] of [
    ['irrev-empty-old.md', 2],
    ['irrev-delete.md', 3],
    ['irrev-replace-all.md', 1],
    ['irrev-missing-disk.md', 1],
    ['irrev-followed-write.md', 1],
  ]) {
    const a = byTitle(title);
    assert.ok(a, `应包含 ${title}`);
    assert.equal(a.versions[verIdx].snapshotQuality, 'patch-only', `${title} v${verIdx + 1} 列表态必须直接收敛为 patch-only`);
    assert.equal(a.versions[verIdx].contentHash, null);
    assert.equal(a.versions[verIdx].byteLength, null);
    const det = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(a.id)}/versions/${verIdx + 1}?projectHash=${encodeURIComponent(s.hash)}`);
    assert.equal(det.status, 200, `${title} 详情`);
    assert.equal(det.json.snapshotQuality, 'patch-only');
    assert.equal(det.json.content, null, `${title} patch-only content 应为 null`);
    assert.ok(typeof det.json.diffFromPrev === 'string' && det.json.diffFromPrev.length > 0, `${title} 应保留非空 diffFromPrev`);
  }

  // 验证非唯一匹配与 MultiEdit 部分失配：详情均降级 patch-only
  for (const title of ['irrev-non-unique.md', 'irrev-multiedit-bad.md']) {
    const a = byTitle(title);
    assert.ok(a, `应包含 ${title}`);
    assert.notEqual(a.versions[1].snapshotQuality, 'full', `${title} v2 不应为 full`);
    const det = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(a.id)}/versions/2?projectHash=${encodeURIComponent(s.hash)}`);
    assert.equal(det.status, 200, `${title} v2 详情`);
    assert.equal(det.json.snapshotQuality, 'patch-only', `${title} v2 详情应降级 patch-only`);
    assert.equal(det.json.content, null);
    assert.ok(typeof det.json.diffFromPrev === 'string' && det.json.diffFromPrev.length > 0);
  }

  // 验证跨非相邻 patch-only 版本 diff 返回 422 ARTIFACT_DIFF_UNAVAILABLE
  const delArt = byTitle('irrev-delete.md');
  const diff422 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(delArt.id)}/diff?projectHash=${encodeURIComponent(s.hash)}&from=2&to=4`);
  assertErrorShape(diff422, 422, 'ARTIFACT_DIFF_UNAVAILABLE', '跨非相邻 patch-only diff');
});

// ---------------------------------------------------------------------------
// A-05 [B-03 API] 计划书聚合（保留回滚版 + 最新标题）、同名代码块归并、独立 mermaid、非法 includeCode=2
// ---------------------------------------------------------------------------
await runCase('A-05 [B-03 API] 计划书多版/回滚/标题、同名 JSX 归并、Mermaid 独立与 includeCode=2 拦截', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a05'), label: 'A05 计划与代码块' });
  const planV1 = '# 初版计划\n\n- 步骤 A\n';
  const planV2 = '# 最终计划\n\n- 步骤 A\n- 步骤 B\n';

  b.addUser('给出第一版计划和计数器原型');
  b.addPlan(planV1, { approved: true });
  b.addAssistantText([
    '第一版组件：',
    '```jsx',
    '// CounterCard',
    'export default function CounterCard() {',
    '  return <div>Counter v1</div>;',
    '}',
    '```',
  ].join('\n'));

  b.addUser('修订计划为最终版，升级组件并补充流程图');
  b.addPlan(planV2, { approved: true });
  b.addAssistantText([
    '第二版组件与流程图：',
    '```jsx',
    '// CounterCard',
    'export default function CounterCard() {',
    '  return <div>Counter v2</div>;',
    '}',
    '```',
    '',
    '```mermaid',
    'flowchart TD',
    '  A[输入] --> B[处理] --> C[输出]',
    '```',
  ].join('\n'));

  let s = b.flush();
  // 先验证 2 版计划时顶层 title 为「最终计划」
  const list2 = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(list2.status, 200, list2.text);
  const plan2 = list2.json.artifacts.find((a) => a.id === 'plan:session');
  assert.ok(plan2, '应返回 plan:session');
  assert.equal(plan2.versionCount, 2);
  assert.equal(plan2.title, '最终计划', '2 版计划时顶层 title 应取 v2 首行标题');

  // 追加第 3 份回滚与第 1 份相同内容的计划书（短暂等待确保文件 mtime 更新）
  await new Promise((r) => setTimeout(r, 30));
  b.addUser('计划回滚回初版');
  b.addPlan(planV1, { approved: true });
  b.addAssistantText('已恢复初版计划');
  s = b.flush();

  const list3 = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(list3.status, 200, list3.text);

  const plan3 = list3.json.artifacts.find((a) => a.id === 'plan:session');
  assert.ok(plan3, '应返回 plan:session');
  assert.equal(plan3.sourceType, 'plan');
  assert.equal(plan3.category, 'plan');
  assert.equal(plan3.renderKind, 'markdown');
  assert.equal(plan3.versionCount, 3, '回滚与 v1 相同内容须保留为第 3 版');
  assert.equal(plan3.title, '初版计划', '顶层 title 应取最新版 v3 首行标题');

  const jsxArts = list3.json.artifacts.filter((a) => a.sourceType === 'fence' && a.renderKind === 'jsx');
  assert.equal(jsxArts.length, 1, `跨回合同名 jsx 应归并成 1 条，实际 ${jsxArts.length}`);
  assert.match(jsxArts[0].id, ARTIFACT_ID_RE);
  assert.equal(jsxArts[0].category, 'preview');
  assert.equal(jsxArts[0].versionCount, 2, '归并后应为 2 个版本');

  const mmdArts = list3.json.artifacts.filter((a) => a.sourceType === 'fence' && a.renderKind === 'mermaid');
  assert.equal(mmdArts.length, 1, 'mermaid 应独立为 1 条');
  assert.equal(mmdArts[0].versionCount, 1);

  // 按 r306 契约：不再使用 includeCode 参数，传入多余未识别查询参数不影响返回结果
  const extraParamRes = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}&includeCode=2`);
  assert.equal(extraParamRes.status, 200, `传入多余查询参数应不影响返回结果，实际 ${extraParamRes.status}: ${extraParamRes.text}`);
  assert.equal(extraParamRes.json.totalCount, list3.json.totalCount);
  assert.equal(Object.prototype.hasOwnProperty.call(extraParamRes.json, 'codeArtifactCount'), false);
});

// ---------------------------------------------------------------------------
// A-06 [B-04] 分支回退一致性（过滤废弃分支子代理 + 新增/追加子代理立即可见）
// ---------------------------------------------------------------------------
await runCase('A-06 [B-04] 过滤废弃分支子代理、活跃子代理绑定主回合 UUID 与新增子代理无脏缓存', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a06'), label: 'A06 分支回退与子代理' });
  const abandonedFile = path.join(b.ws.wsPath, 'docs', 'abandoned.md');
  const activeFile = path.join(b.ws.wsPath, 'docs', 'active-sub.md');
  const activeFile2 = path.join(b.ws.wsPath, 'docs', 'active-sub2.md');

  b.addUser('公共第一轮');
  const branchPoint = b.addAssistantText('第一轮完成');

  // 废弃分支：parentUuid = branchPoint
  b.addUser('废弃分支：派子代理写 abandoned.md', { parentUuid: branchPoint });
  const abCall = b.addToolCall('Agent', { description: '废弃子代理', prompt: '写 abandoned.md' }, {
    toolUseResult: { status: 'completed', agentId: 'subabandoned01', agentType: 'general-purpose' },
  });
  b.addAssistantText('废弃分支结束');
  writeDiskFile(abandonedFile, '# Abandoned\n');
  b.writeSubagent('subabandoned01', abCall.toolId, [{ type: 'write', filePath: abandonedFile, content: '# Abandoned\n' }]);

  // 活跃分支：同样从 branchPoint 分叉，排在后面且作为 leafUuid
  const uActive = b.addUser('活跃分支：派子代理写 active-sub.md', { parentUuid: branchPoint });
  const acCall = b.addToolCall('Agent', { description: '活跃子代理1', prompt: '写 active-sub.md' }, {
    toolUseResult: { status: 'completed', agentId: 'subactive01', agentType: 'general-purpose' },
  });
  const activeLeaf = b.addAssistantText('活跃分支完成');
  writeDiskFile(activeFile, '# Active Sub v1\n');
  const sub1 = b.writeSubagent('subactive01', acCall.toolId, [{ type: 'write', filePath: activeFile, content: '# Active Sub v1\n' }]);

  const s = b.flush({ leafUuid: activeLeaf });

  const first = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.artifacts.some((a) => a.title === 'abandoned.md'), false, '废弃分支子代理产物不得出现');
  const act1 = first.json.artifacts.find((a) => a.title === 'active-sub.md');
  assert.ok(act1, '活跃分支子代理产物 active-sub.md 应出现');
  assert.equal(act1.versionCount, 1);
  assert.equal(act1.versions[0].turnUuid, uActive, '子代理产物 turnUuid 应绑定发起该子代理的主回合 UUID');
  assert.ok(act1.versions[0].subagent, '子代理产物应标记 subagent 字段');

  // B-04(b)：首次查询后，(1) 向已有活跃子代理追加新编辑，(2) 活跃分支新诞生子代理文件
  await new Promise((r) => setTimeout(r, 30));
  writeDiskFile(activeFile, '# Active Sub v2\n');
  b.writeSubagent('subactive01', acCall.toolId, [
    { type: 'write', filePath: activeFile, content: '# Active Sub v1\n' },
    { type: 'edit', filePath: activeFile, oldString: 'Active Sub v1', newString: 'Active Sub v2' },
  ]);
  assert.ok(fs.existsSync(sub1.subFile));

  const uActive2 = b.addUser('活跃分支第三轮：再派子代理写 active-sub2.md', { parentUuid: activeLeaf });
  const acCall2 = b.addToolCall('Agent', { description: '活跃子代理2', prompt: '写 active-sub2.md' }, {
    toolUseResult: { status: 'completed', agentId: 'subactive02', agentType: 'general-purpose' },
  });
  const newLeaf = b.addAssistantText('第三轮完成');
  writeDiskFile(activeFile2, '# Active Sub 2\n');
  b.writeSubagent('subactive02', acCall2.toolId, [{ type: 'write', filePath: activeFile2, content: '# Active Sub 2\n' }]);
  b.flush({ leafUuid: newLeaf });

  const second = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.artifacts.some((a) => a.title === 'abandoned.md'), false, '刷新后废弃分支产物仍不得出现');
  const act1After = second.json.artifacts.find((a) => a.title === 'active-sub.md');
  const act2After = second.json.artifacts.find((a) => a.title === 'active-sub2.md');
  assert.ok(act1After && act2After, '新增子代理产物与既有子代理更新均应立即可见（不得命中脏缓存）');
  assert.equal(act1After.versionCount, 2, '既有子代理追加写入后版本数应升至 2');
  assert.equal(act2After.versionCount, 1);
  assert.equal(act2After.versions[0].turnUuid, uActive2);
});

// ---------------------------------------------------------------------------
// A-07 [B-05] Windows 路径归一（\\?\ 长路径 / 大小写 / 正反斜杠）与 CRLF 兼容
// ---------------------------------------------------------------------------
await runCase('A-07 [B-05] Windows 三形态路径归一、先 Write 后 Edit 与首版 Edit 盘面 CRLF 兼容', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a07'), label: 'A07 Windows 路径与 CRLF' });

  // 1) Windows 三形态路径交替写入/编辑 + CRLF Write 配 LF Edit
  b.addUser('Windows 路径三形态写入与 CRLF 编辑');
  b.addWrite('\\\\?\\C:\\Proj\\Docs\\Spec.md', '# WinSpec\r\nAlpha line\r\nBeta line\r\n');
  b.addEdit('C:\\Proj\\Docs\\Spec.md', 'Alpha line\nBeta line', 'Alpha v2\nBeta line');
  b.addEdit('c:/proj/docs/spec.md', 'Beta line', 'Beta v3');

  // 2) 先 Write 新建后断链 Edit，磁盘文件为 CRLF 而 Edit 参数为 LF（测试盘面逆推 CRLF 兼容，按 r306 新建收录契约同步）
  const crlfDiskFile = path.join(b.ws.wsPath, 'docs', 'crlf-disk.md');
  writeDiskFile(crlfDiskFile, '# CRLF Doc\r\nRowA-v2\r\nRowB-v2\r\n');
  b.addWrite(crlfDiskFile, '# CRLF Doc\r\nInitLine\r\n');
  b.addEdit(crlfDiskFile, 'RowA-v1\nRowB-v1', 'RowA-v2\nRowB-v2');
  b.addAssistantText('完成 Windows 与 CRLF 测试');

  const s = b.flush();
  const listRes = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(listRes.status, 200, listRes.text);

  const winArts = listRes.json.artifacts.filter((a) => a.title.toLowerCase() === 'spec.md');
  assert.equal(winArts.length, 1, `Windows 三形态路径应聚合为 1 条，实际 ${winArts.length}`);
  assert.match(winArts[0].id, ARTIFACT_ID_RE);
  assert.equal(winArts[0].versionCount, 3, '三形态路径交替修改应串联为 3 个版本');

  const winV3 = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(winArts[0].id)}/versions/3?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(winV3.status, 200, winV3.text);
  assert.equal(winV3.json.snapshotQuality, 'full');
  assert.ok(winV3.json.content.includes('Alpha v2') && winV3.json.content.includes('Beta v3'), `Windows v3 内容异常: ${winV3.json.content}`);

  const crlfArt = listRes.json.artifacts.find((a) => a.title === 'crlf-disk.md');
  assert.ok(crlfArt, '应包含 crlf-disk.md');
  assert.equal(crlfArt.versions[1].snapshotQuality, 'reconstructable', 'CRLF 盘面 + LF Edit 断链版应可反推');
  const crlfDet = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(crlfArt.id)}/versions/2?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(crlfDet.status, 200, crlfDet.text);
  assert.equal(crlfDet.json.snapshotQuality, 'reconstructed');
  assert.ok(crlfDet.json.content.includes('RowA-v2') && crlfDet.json.content.includes('RowB-v2'));
});

// ---------------------------------------------------------------------------
// A-08 [B-06(a)(c)] 参数校验 400 / 404 与敏感凭据/越界符号链 403 ARTIFACT_FORBIDDEN 闭环
// ---------------------------------------------------------------------------
await runCase('A-08 [B-06(a)(c)] 非法参数 400、会话/制品缺失 404、凭据隐藏与符号链掉包 403 闭环', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a08'), label: 'A08 安全与 403 闭环' });
  const envFile = path.join(b.ws.wsPath, '.env');
  const envLocal = path.join(b.ws.wsPath, '.env.local');
  const pemFile = path.join(b.ws.wsPath, 'cert.pem');
  const keyFile = path.join(b.ws.wsPath, 'private.key');
  const gitCred = path.join(b.ws.wsPath, '.git-credentials');
  const sshCfg = path.join(HOME_DIR, '.ssh', 'config');
  const claudeSettings = path.join(HOME_DIR, '.claude', 'settings.json');
  const swapCredFile = path.join(b.ws.wsPath, 'docs', 'swap-cred.md');
  const swapOutFile = path.join(b.ws.wsPath, 'docs', 'swap-out.md');
  const outsideFile = path.join(WS_ROOT, 'outside-a08-secret.txt');

  writeDiskFile(envFile, 'API_KEY=secret\n');
  writeDiskFile(envLocal, 'TOKEN=secret2\n');
  writeDiskFile(pemFile, '-----BEGIN CERTIFICATE-----\n');
  writeDiskFile(keyFile, '-----BEGIN PRIVATE KEY-----\n');
  writeDiskFile(gitCred, 'https://user:pass@github.com\n');
  writeDiskFile(swapCredFile, '# Initially Safe 1\n');
  writeDiskFile(swapOutFile, '# Initially Safe 2\n');
  writeDiskFile(outsideFile, 'OUTSIDE_SECRET\n');

  b.addUser('写入敏感文件与两个待测试文档');
  b.addWrite(envFile, 'API_KEY=secret\n');
  b.addWrite(envLocal, 'TOKEN=secret2\n');
  b.addWrite(pemFile, '-----BEGIN CERTIFICATE-----\n');
  b.addWrite(keyFile, '-----BEGIN PRIVATE KEY-----\n');
  b.addWrite(gitCred, 'https://user:pass@github.com\n');
  b.addWrite(sshCfg, 'Host demo\n');
  b.addWrite(claudeSettings, '{"model":"x"}\n');
  b.addWrite(swapCredFile, '# Initially Safe 1\n');
  b.addWrite(swapOutFile, '# Initially Safe 2\n');
  b.addAssistantText('写入完毕');
  const s = b.flush();

  // (a) 参数校验 400 与 404
  assertErrorShape(await api('GET', `/api/sessions/not-a-uuid/artifacts?projectHash=${encodeURIComponent(s.hash)}`), 400, 'ARTIFACT_INVALID_PARAM', '非法 sessionId');
  assertErrorShape(await api('GET', `/api/sessions/${s.sid}/artifacts`), 400, 'ARTIFACT_INVALID_PARAM', '缺 projectHash');
  assertErrorShape(await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=../evil`), 400, 'ARTIFACT_INVALID_PARAM', '非法 projectHash');
  assertErrorShape(await api('GET', `/api/sessions/${s.sid}/artifacts/bad%2Fid/versions/1?projectHash=${encodeURIComponent(s.hash)}`), 400, 'ARTIFACT_INVALID_PARAM', '含斜杠 artifactId');
  assertErrorShape(await api('GET', `/api/sessions/${s.sid}/artifacts/file:abc123/versions/0?projectHash=${encodeURIComponent(s.hash)}`), 400, 'ARTIFACT_INVALID_PARAM', 'version=0');
  assertErrorShape(await api('GET', `/api/sessions/${s.sid}/artifacts/file:abc123/diff?projectHash=${encodeURIComponent(s.hash)}&from=0&to=1`), 400, 'ARTIFACT_INVALID_PARAM', 'diff from=0');

  const ghostSid = crypto.randomUUID();
  assertErrorShape(await api('GET', `/api/sessions/${ghostSid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`), 404, 'ARTIFACT_SESSION_NOT_FOUND', '不存在会话列表');
  assertErrorShape(await api('GET', `/api/sessions/${ghostSid}/artifacts/file:0000000000000000/versions/1?projectHash=${encodeURIComponent(s.hash)}`), 404, 'ARTIFACT_SESSION_NOT_FOUND', '不存在会话详情');
  assertErrorShape(await api('GET', `/api/sessions/${s.sid}/artifacts/file:0000000000000000/versions/1?projectHash=${encodeURIComponent(s.hash)}`), 404, 'ARTIFACT_NOT_FOUND', '不存在制品详情');

  // (c) 敏感凭据文件在列表中全部隐藏
  const list1 = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(list1.status, 200, list1.text);
  const titles1 = list1.json.artifacts.map((a) => a.title);
  for (const forbidden of ['.env', '.env.local', 'cert.pem', 'private.key', '.git-credentials', 'config', 'settings.json']) {
    assert.equal(titles1.includes(forbidden), false, `敏感凭据 ${forbidden} 必须在列表中隐藏`);
  }

  const aSwapCred = list1.json.artifacts.find((a) => a.title === 'swap-cred.md');
  const aSwapOut = list1.json.artifacts.find((a) => a.title === 'swap-out.md');
  assert.ok(aSwapCred && aSwapOut, '初始安全文档应可见并可取到真实 artifactId');

  // 将普通文档替换为指向受保护凭据 / 工作区外文件的符号链
  fs.unlinkSync(swapCredFile);
  fs.symlinkSync(claudeSettings, swapCredFile);
  fs.unlinkSync(swapOutFile);
  fs.symlinkSync(outsideFile, swapOutFile);

  const list2 = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`);
  assert.equal(list2.status, 200, list2.text);
  assert.equal(list2.json.artifacts.some((a) => a.id === aSwapCred.id), false, '掉包为凭据符号链后列表须隐藏');
  assert.equal(list2.json.artifacts.some((a) => a.id === aSwapOut.id), false, '掉包为越界符号链后列表须隐藏');

  // 直接按 artifactId 访问详情与 diff 必须统一返回 403 ARTIFACT_FORBIDDEN（非 404）且零路径泄露
  for (const [label, artId] of [['凭据符号链', aSwapCred.id], ['越界符号链', aSwapOut.id]]) {
    const det = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(artId)}/versions/1?projectHash=${encodeURIComponent(s.hash)}`);
    assertErrorShape(det, 403, 'ARTIFACT_FORBIDDEN', `${label} 详情`);
    assertNoPathLeak(det.text, `${label} 详情 403`);

    const dif = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(artId)}/diff?projectHash=${encodeURIComponent(s.hash)}&from=1&to=1`);
    assertErrorShape(dif, 403, 'ARTIFACT_FORBIDDEN', `${label} diff`);
    assertNoPathLeak(dif.text, `${label} diff 403`);
  }
});

// ---------------------------------------------------------------------------
// A-09 [B-06(b)] POST /api/files/reveal 路径安全、保留设备名、ADS、UNC、FIFO 与合法 v1..v2.md 放行
// ---------------------------------------------------------------------------
await runCase('A-09 [B-06(b)] POST /api/files/reveal 全路径安全拦截与 v1..v2.md 放行', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a09'), label: 'A09 Reveal 安全' });
  const ws = b.ws.wsPath;
  const subDir = path.join(ws, 'docs');
  const dotDotNameFile = path.join(subDir, 'v1..v2.md');
  const envFile = path.join(ws, '.env');
  const outsideFile = path.join(WS_ROOT, 'a09-outside.txt');
  const escapeLink = path.join(subDir, 'escape-link.md');
  const fifoPath = path.join(subDir, 'reveal-fifo');

  writeDiskFile(dotDotNameFile, '# Valid double dot filename\n');
  writeDiskFile(envFile, 'SECRET=1\n');
  writeDiskFile(outsideFile, 'OUTSIDE\n');
  fs.symlinkSync(outsideFile, escapeLink);
  let hasFifo = false;
  try {
    execFileSync('mkfifo', [fifoPath]);
    hasFifo = true;
  } catch {}
  b.addUser('初始化工作区');
  b.addWrite(dotDotNameFile, '# Valid double dot filename\n');
  b.flush();

  // 400 FILE_REVEAL_INVALID_PATH
  for (const [label, p] of [
    ['空路径', ''],
    ['相对路径', 'docs/v1..v2.md'],
    ['含 .. 路径段', `${subDir}/../docs/v1..v2.md`],
    ['含 . 路径段', `${subDir}/./v1..v2.md`],
    ['长路径前缀含 .. 段', '\\\\?\\C:\\Proj\\..\\a.md'],
    ['含 NUL 字节', `${dotDotNameFile}\0.txt`],
    ['含双引号', `${subDir}/"evil".md`],
    ['含换行控制符', `${subDir}/bad\nname.md`],
  ]) {
    const r = await api('POST', '/api/files/reveal', { path: p });
    assertErrorShape(r, 400, 'FILE_REVEAL_INVALID_PATH', `reveal ${label}`);
    assertNoPathLeak(r.text, `reveal ${label}`);
  }

  // 400 FILE_REVEAL_NOT_REGULAR_FILE
  assertErrorShape(await api('POST', '/api/files/reveal', { path: subDir }), 400, 'FILE_REVEAL_NOT_REGULAR_FILE', 'reveal 目录');
  if (hasFifo) {
    assertErrorShape(await api('POST', '/api/files/reveal', { path: fifoPath }), 400, 'FILE_REVEAL_NOT_REGULAR_FILE', 'reveal FIFO');
  }

  // 403 FILE_REVEAL_FORBIDDEN
  for (const [label, p] of [
    ['工作区外路径', outsideFile],
    ['越界符号链', escapeLink],
    ['受保护 .env', envFile],
    ['家目录凭据 ~/.ssh/config', path.join(HOME_DIR, '.ssh', 'config')],
    ['受保护 ~/.claude/settings.json', path.join(HOME_DIR, '.claude', 'settings.json')],
    ['Windows UNC', '\\\\host\\share\\a.md'],
    ['Windows 长路径 UNC', '\\\\?\\UNC\\host\\share\\a.md'],
    ['Windows 设备路径', '\\\\.\\pipe\\test'],
    ['NTFS ADS', `${subDir}/doc.md:stream`],
    ['DOS 保留名 CON.tar.gz', `${subDir}/CON.tar.gz`],
    ['DOS 保留名 NUL.a.b', `${subDir}/NUL.a.b`],
    ['DOS 保留名 COM1.md', `${subDir}/COM1.md`],
  ]) {
    const r = await api('POST', '/api/files/reveal', { path: p });
    assertErrorShape(r, 403, 'FILE_REVEAL_FORBIDDEN', `reveal ${label}`);
    assertNoPathLeak(r.text, `reveal ${label}`);
  }

  // 404 FILE_REVEAL_NOT_FOUND
  assertErrorShape(await api('POST', '/api/files/reveal', { path: path.join(subDir, 'missing.md') }), 404, 'FILE_REVEAL_NOT_FOUND', 'reveal 不存在文件');

  // 合法文件名 v1..v2.md 放行（通过安全校验，不返 400/403/404）
  const okReveal = await api('POST', '/api/files/reveal', { path: dotDotNameFile });
  assert.equal(okReveal.status, 200, `合法文件名 v1..v2.md 应放行返回 200，实际 ${okReveal.status}: ${okReveal.text}`);
  assert.equal(okReveal.json.ok, true);
});

// ---------------------------------------------------------------------------
// A-10 [B-07(a)(b)] 超大文件 (>512 KiB) 有界截断 + FIFO / 二进制文件不挂起不吐乱码
// ---------------------------------------------------------------------------
await runCase('A-10 [B-07(a)(b)] 超 512 KiB 有界截断、FIFO 与二进制 NUL 文件不挂起不吐乱码', async () => {
  const b = createSessionBuilder({ homeDir: HOME_DIR, wsPath: wsFor('a10'), label: 'A10 大文件与 FIFO/二进制' });
  const hugeFile = path.join(b.ws.wsPath, 'docs', 'huge.md');
  const binFile = path.join(b.ws.wsPath, 'docs', 'binary.md');
  const fifoFile = path.join(b.ws.wsPath, 'docs', 'pipe.md');

  const hugeText = `# Huge Document\n${'A'.repeat(600_000)}\nEND_MARKER\n`;
  writeDiskFile(hugeFile, hugeText);
  writeDiskFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0xff, 0xfe, 0x41, 0x42]));
  let hasFifo = false;
  try {
    fs.mkdirSync(path.dirname(fifoFile), { recursive: true });
    execFileSync('mkfifo', [fifoFile]);
    hasFifo = true;
  } catch {}

  b.addUser('生成大文件与非文本特殊文件记录');
  b.addWrite(hugeFile, hugeText);
  b.addWrite(binFile, '# init bin\n');
  b.addEdit(binFile, 'old-bin', 'new-bin');
  if (hasFifo) {
    b.addWrite(fifoFile, '# init fifo\n');
    b.addEdit(fifoFile, 'old-fifo', 'new-fifo');
  }
  b.addAssistantText('完成');
  const s = b.flush();

  // 4 秒超时，证明处理 FIFO 与大文件不挂起
  const listRes = await api('GET', `/api/sessions/${s.sid}/artifacts?projectHash=${encodeURIComponent(s.hash)}`, undefined, { timeoutMs: 4_000 });
  assert.equal(listRes.status, 200, listRes.text);

  const hugeArt = listRes.json.artifacts.find((a) => a.title === 'huge.md');
  assert.ok(hugeArt, '应包含 huge.md');
  assert.equal(hugeArt.versions[0].oversized, true, '列表态超 512 KiB 应标记 oversized=true');

  const hugeDet = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(hugeArt.id)}/versions/1?projectHash=${encodeURIComponent(s.hash)}`, undefined, { timeoutMs: 4_000 });
  assert.equal(hugeDet.status, 200, hugeDet.text);
  assert.equal(hugeDet.json.oversized, true);
  assert.equal(hugeDet.json.truncated, true);
  assert.ok(hugeDet.json.byteLength > 524_288, `byteLength 应大于 524288，实际 ${hugeDet.json.byteLength}`);
  assert.equal(typeof hugeDet.json.content, 'string');
  assert.ok(Buffer.byteLength(hugeDet.json.content, 'utf8') <= 524_288 + 4096, '超大正文必须有界截断');

  const binArt = listRes.json.artifacts.find((a) => a.title === 'binary.md');
  assert.ok(binArt, '应包含 binary.md 以验证二进制盘面反推保护');
  const binDet = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(binArt.id)}/versions/2?projectHash=${encodeURIComponent(s.hash)}`, undefined, { timeoutMs: 4_000 });
  assert.equal(binDet.status, 200, binDet.text);
  if (binDet.json.content !== null) {
    assert.equal(binDet.json.content.includes('\0'), false, '二进制文件不得吐出含原始 NUL 字节的乱码');
  } else {
    assert.equal(binDet.json.snapshotQuality, 'patch-only');
  }

  if (hasFifo) {
    const fifoArt = listRes.json.artifacts.find((a) => a.title === 'pipe.md');
    if (fifoArt) {
      const fifoDet = await api('GET', `/api/sessions/${s.sid}/artifacts/${encodeURIComponent(fifoArt.id)}/versions/2?projectHash=${encodeURIComponent(s.hash)}`, undefined, { timeoutMs: 4_000 });
      assert.ok([200, 403].includes(fifoDet.status), `FIFO 不应 500 或挂起，实际 ${fifoDet.status}`);
      if (fifoDet.status === 200) {
        assert.equal(fifoDet.json.content, null, 'FIFO 不可按盘面普通文件反推正文');
      }
    }
  }
});

// ---------------------------------------------------------------------------
// A-11 [B-07(c)] POST /api/artifacts/export 白名单后缀、1 MiB 上限、高危目录与符号链防覆写
// ---------------------------------------------------------------------------
await runCase('A-11 [B-07(c)] POST /api/artifacts/export 白名单后缀定型、1 MiB 限流、高危目录与符号链防覆写', async () => {
  const dlDir = path.join(HOME_DIR, 'Downloads');
  fs.mkdirSync(dlDir, { recursive: true });
  const settingsPath = path.join(HOME_DIR, '.claude', 'settings.json');
  const settingsOrig = fs.readFileSync(settingsPath, 'utf8');

  // 1) 合法默认导出：大小写白名单后缀原样保留
  const expMd = await api('POST', '/api/artifacts/export', { content: '# Export MD\n', fileName: 'Report.MD' });
  assert.equal(expMd.status, 200, expMd.text);
  assert.equal(expMd.json.ok, true);
  assert.ok(expMd.json.path.endsWith('Report.MD'), `大小写白名单后缀 .MD 应保留，实际 ${expMd.json.path}`);
  assert.equal(fs.readFileSync(expMd.json.path, 'utf8'), '# Export MD\n');

  // 2) 无扩展名与非白名单扩展名一律自动追加 .txt
  for (const [fname, content] of [
    ['README', 'no ext'],
    ['script.sh', '#!/bin/sh\necho hi'],
    ['launcher.command', 'echo hi'],
    ['run.py', 'print(1)'],
  ]) {
    const r = await api('POST', '/api/artifacts/export', { content, fileName: fname });
    assert.equal(r.status, 200, `export ${fname}: ${r.text}`);
    assert.ok(r.json.path.endsWith('.txt'), `${fname} 应自动追加 .txt 定型，实际 ${r.json.path}`);
    assert.equal(fs.readFileSync(r.json.path, 'utf8'), content);
  }

  // 指定 targetPath 含非白名单 .sh 后缀 -> 返回实际定型 .txt 路径，且原始 .sh 不被创建
  const rawShTarget = path.join(dlDir, 'deploy.sh');
  const expTargetSh = await api('POST', '/api/artifacts/export', { content: 'echo safe', fileName: 'deploy.sh', targetPath: rawShTarget });
  assert.equal(expTargetSh.status, 200, expTargetSh.text);
  assert.ok(expTargetSh.json.path.endsWith('deploy.sh.txt'), `targetPath=.sh 应追加 .txt，实际 ${expTargetSh.json.path}`);
  assert.equal(fs.existsSync(rawShTarget), false, '不得落盘原始可执行 .sh 文件');
  assert.equal(fs.readFileSync(expTargetSh.json.path, 'utf8'), 'echo safe');

  // 3) 超过 1 MiB -> 413 ARTIFACT_EXPORT_TOO_LARGE
  const over1M = await api('POST', '/api/artifacts/export', { content: 'x'.repeat(1_048_577), fileName: 'big.txt' });
  assertErrorShape(over1M, 413, 'ARTIFACT_EXPORT_TOO_LARGE', '超过 1 MiB');

  // 4) 非法参数 -> 400 ARTIFACT_EXPORT_INVALID_PARAM
  const missingParent = path.join(dlDir, 'no-such-parent-r303', 'out.md');
  for (const [label, body] of [
    ['缺失 content', { fileName: 'a.md' }],
    ['非字符串 content', { content: 123, fileName: 'a.md' }],
    ['相对 targetPath', { content: 'hi', fileName: 'a.md', targetPath: 'Downloads/a.md' }],
    ['含 .. 路径段', { content: 'hi', fileName: 'a.md', targetPath: `${dlDir}/../Downloads/a.md` }],
    ['直接父目录不存在', { content: 'hi', fileName: 'a.md', targetPath: missingParent }],
    ['目标已存在为目录', { content: 'hi', fileName: 'a.md', targetPath: dlDir }],
  ]) {
    assertErrorShape(await api('POST', '/api/artifacts/export', body), 400, 'ARTIFACT_EXPORT_INVALID_PARAM', `export ${label}`);
  }
  assert.equal(fs.existsSync(path.dirname(missingParent)), false, '不得自动递归创建不存在的 targetPath 父目录');

  // 5) 安全拦截 -> 403 ARTIFACT_EXPORT_FORBIDDEN（含符号链指向 ~/.claude/settings.json）
  const credSymlink = path.join(dlDir, 'a.md');
  try { fs.unlinkSync(credSymlink); } catch {}
  fs.symlinkSync(settingsPath, credSymlink);

  const dirSymlink = path.join(dlDir, 'link-claude');
  try { fs.unlinkSync(dirSymlink); } catch {}
  fs.symlinkSync(path.join(HOME_DIR, '.claude'), dirSymlink);

  const gitDir = path.join(HOME_DIR, 'repo-a11', '.git');
  const vscodeDir = path.join(HOME_DIR, 'repo-a11', '.vscode');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(vscodeDir, { recursive: true });

  for (const [label, body] of [
    ['隐藏点文件名 .zshrc（targetPath）', { content: 'evil', fileName: '.zshrc', targetPath: path.join(dlDir, '.zshrc') }],
    ['隐藏点文件名 .env（targetPath）', { content: 'evil', fileName: '.env', targetPath: path.join(dlDir, '.env') }],
    ['落入 .claude 目录', { content: 'evil', fileName: 'x.md', targetPath: path.join(HOME_DIR, '.claude', 'x.md') }],
    ['落入 .git 目录', { content: 'evil', fileName: 'x.md', targetPath: path.join(gitDir, 'x.md') }],
    ['落入 .vscode 目录', { content: 'evil', fileName: 'x.md', targetPath: path.join(vscodeDir, 'x.md') }],
    ['落入 ~/.ssh 目录', { content: 'evil', fileName: 'x.md', targetPath: path.join(HOME_DIR, '.ssh', 'x.md') }],
    ['经目录符号链落入 .claude', { content: 'evil', fileName: 'x.md', targetPath: path.join(dirSymlink, 'x.md') }],
    ['文件符号链指向 ~/.claude/settings.json', { content: 'HIJACKED', fileName: 'a.md', targetPath: credSymlink }],
    ['UNC 路径', { content: 'evil', fileName: 'a.md', targetPath: '\\\\host\\share\\a.md' }],
    ['NTFS ADS', { content: 'evil', fileName: 'a.md', targetPath: `${dlDir}/doc.md:stream` }],
    ['DOS 保留名 CON.md', { content: 'evil', fileName: 'CON.md', targetPath: path.join(dlDir, 'CON.md') }],
    ['DOS 保留名 NUL.tar.gz', { content: 'evil', fileName: 'NUL.tar.gz', targetPath: path.join(dlDir, 'NUL.tar.gz') }],
  ]) {
    const r = await api('POST', '/api/artifacts/export', body);
    assertErrorShape(r, 403, 'ARTIFACT_EXPORT_FORBIDDEN', `export ${label}`);
    assertNoPathLeak(r.text, `export ${label}`);
  }

  assert.equal(fs.readFileSync(settingsPath, 'utf8'), settingsOrig, '受保护凭据 ~/.claude/settings.json 必须零变更');
});

// ---------------------------------------------------------------------------
// A-12 [B-06/全局契约] 全量错误响应格式一致性与零路径/堆栈泄露审计
// ---------------------------------------------------------------------------
await runCase('A-12 [B-06/全局契约] 全量 4xx/5xx 错误响应格式统一且零本地绝对路径或调用栈泄露', async () => {
  assert.ok(collectedErrorResponses.length >= 25, `应累计校验足够多的错误响应，实际 ${collectedErrorResponses.length}`);
  for (const item of collectedErrorResponses) {
    assert.ok(item.json && item.json.ok === false, `错误响应须为 ok:false JSON: ${item.method} ${item.urlPath} -> ${item.text}`);
    assert.match(String(item.json.code || ''), /^[A-Z][A-Z0-9_]+$/, `错误码格式异常: ${item.json.code}`);
    assert.ok(typeof item.json.error === 'string' && item.json.error.trim().length > 0, `缺少错误文案: ${item.text}`);
    assertNoPathLeak(item.text, `${item.method} ${item.urlPath} (${item.status})`);
  }
});

console.log(`check-api summary: passed=${passed} failed=${failed}`);
process.exit(failed > 0 ? 1 : 0);
