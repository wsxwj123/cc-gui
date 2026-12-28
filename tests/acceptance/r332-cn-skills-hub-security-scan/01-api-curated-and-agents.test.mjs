// r332 黑盒验收 · 国内精选中文技能中心、多源列表与开放生态 ~/.agents/skills/（T01–T06）
// 依据：.devflow/r332-cn-skills-hub-security-scan-接口.md §1 / §2.1 / §2.2 / §2.3 / §5.1 / §5.2
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoStore,
  withIsolatedEnv,
  writeSkillDir,
} from './helpers/r332-harness.mjs';
import { makeSkillMd } from './helpers/zip-fixtures.mjs';

const EXPECTED_CATEGORIES = [
  { id: 'office', label: '办公效率' },
  { id: 'writing', label: '写作学术' },
  { id: 'data', label: '数据分析' },
  { id: 'dev', label: '研发协作' },
];

test('T01 [正常·国内精选离线清单与 4 类结构] 断网下返回 ≥8 个内置原创技能且 refresh=1 静默回退', async () => {
  await withIsolatedEnv('t01', { withStub: false }, async ({ srv }) => {
    const r = await srv.api('GET', '/api/skills/cn-curated');
    assert.equal(r.status, 200, `GET /api/skills/cn-curated 应返 200，实际 ${r.status}: ${r.text.slice(0, 300)}`);
    assertNoStore(r, 'GET /api/skills/cn-curated');

    const body = r.json;
    assert.equal(body?.ok, true);
    assert.equal(body?.schemaVersion, 1);
    assert.equal(body?.offlineReady, true);
    assert.equal(body?.mirrorFallback, false);
    assert.deepEqual(body?.categories, EXPECTED_CATEGORIES, '分类须严格包含 4 个中文类目');

    assert.ok(Array.isArray(body?.skills), 'skills 须为数组');
    assert.ok(body.skills.length >= 8, `离线内置精选技能至少 8 个，实际 ${body.skills.length}`);

    const catCounts = new Map(EXPECTED_CATEGORIES.map((c) => [c.id, 0]));
    const seenIds = new Set();
    for (const sk of body.skills) {
      assert.ok(typeof sk.id === 'string' && sk.id.length > 0, '技能 id 非空');
      assert.ok(!seenIds.has(sk.id.toLowerCase()), `技能 id 不得大小写重复: ${sk.id}`);
      seenIds.add(sk.id.toLowerCase());
      assert.ok(typeof sk.name === 'string' && sk.name.length > 0);
      assert.ok(typeof sk.title === 'string' && sk.title.length > 0);
      assert.ok(catCounts.has(sk.category), `非法分类: ${sk.category}`);
      catCounts.set(sk.category, catCounts.get(sk.category) + 1);
      assert.ok(Array.isArray(sk.tags) && sk.tags.length > 0, `${sk.id} tags 非空`);
      assert.ok(typeof sk.summary === 'string' && sk.summary.length > 0);
      assert.ok(typeof sk.description === 'string' && sk.description.length > 0);
      assert.ok(typeof sk.version === 'string' && sk.version.length > 0);
      assert.ok(typeof sk.author === 'string' && sk.author.length > 0);
      assert.ok(typeof sk.license === 'string' && sk.license.length > 0);
      assert.equal(sk.bundled, true, `${sk.id} 离线内置项 bundled 须为 true`);
      assert.equal(sk.auditStatus, 'verified_builtin', `${sk.id} auditStatus 须为 verified_builtin`);
      assert.equal(sk.installSource, null, `${sk.id} installSource 须为 null`);
      assert.equal(sk.installed, false);
      assert.equal(sk.archived, false);
      assert.equal(sk.installedVersion, null);
      assert.equal(sk.updateAvailable, false);
    }
    for (const [cat, cnt] of catCounts.entries()) {
      assert.ok(cnt >= 1, `分类 ${cat} 至少须覆盖 1 个内置技能`);
    }

    // 断网 refresh=1 静默回退内置列表，不报错、不丢失内置条目
    const rRefresh = await srv.api('GET', '/api/skills/cn-curated?refresh=1');
    assert.equal(rRefresh.status, 200, `refresh=1 断网应静默回退返 200，实际 ${rRefresh.status}`);
    assertNoStore(rRefresh, 'GET /api/skills/cn-curated?refresh=1');
    assert.equal(rRefresh.json?.ok, true);
    assert.equal(rRefresh.json?.offlineReady, true);
    assert.ok((rRefresh.json?.skills?.length || 0) >= body.skills.length, 'refresh 回退不得少于内置数量');
  });
});

test('T02 [正常/边界·内置精选预览、一键安装、归档区不阻断与活跃目录冲突保护]', async () => {
  await withIsolatedEnv('t02', { withStub: false }, async ({ srv }) => {
    const listRes = await srv.api('GET', '/api/skills/cn-curated');
    assert.equal(listRes.status, 200);
    const first = listRes.json?.skills?.[0];
    assert.ok(first?.id, '须返回至少 1 个内置技能');

    // 1. 预览内置技能 SKILL.md
    const prev = await srv.api('GET', `/api/skills/cn-curated/${encodeURIComponent(first.id)}/preview`);
    assert.equal(prev.status, 200, `预览应返 200，实际 ${prev.status}: ${prev.text.slice(0, 200)}`);
    assertNoStore(prev, 'cn-curated preview');
    assert.equal(prev.json?.ok, true);
    assert.equal(prev.json?.id, first.id);
    assert.equal(prev.json?.title, first.title);
    assert.equal(prev.json?.version, first.version);
    assert.ok(typeof prev.json?.content === 'string' && prev.json.content.length > 20, '预览正文非空');

    // 预览不存在 ID -> 404 SKILL_NOT_FOUND；非法 ID -> 400 SKILL_INVALID_ID
    const prev404 = await srv.api('GET', '/api/skills/cn-curated/cn-does-not-exist-999/preview');
    assert.equal(prev404.status, 404);
    assert.equal(prev404.json?.code, 'SKILL_NOT_FOUND');

    const prevBad = await srv.api('GET', `/api/skills/cn-curated/${encodeURIComponent('bad id!')}/preview`);
    assert.equal(prevBad.status, 400);
    assert.equal(prevBad.json?.code, 'SKILL_INVALID_ID');

    // 2. 预置归档区同名历史归档，验证绝不阻断内置一键安装
    writeSkillDir(srv.skillsArchiveDir, first.id, {
      'SKILL.md': makeSkillMd({ name: first.id, description: '历史归档旧版' }),
    });

    const inst = await srv.api('POST', '/api/skills/cn-curated/install', { id: first.id, overwrite: false });
    assert.equal(inst.status, 200, `归档区存在同名时安装不得被阻断，实际 ${inst.status}: ${inst.text.slice(0, 300)}`);
    assertNoStore(inst, 'cn-curated install');
    assert.equal(inst.json?.ok, true);
    assert.equal(inst.json?.id, first.id);
    assert.equal(inst.json?.version, first.version);
    assert.equal(inst.json?.overwritten, false);
    assert.equal(inst.json?.audit?.overallRisk, 'safe');
    assert.equal(inst.json?.audit?.riskScore, 0);
    assert.equal(inst.json?.audit?.findingsCount, 0);
    assert.equal(typeof inst.json?.audit?.scannedAt, 'number');

    const installedMdPath = path.join(srv.skillsDir, first.id, 'SKILL.md');
    assert.ok(fs.existsSync(installedMdPath), '安装后 ~/.claude/skills/<id>/SKILL.md 须真实存在');

    // 核对列表状态
    const listAfter = await srv.api('GET', '/api/skills/cn-curated');
    const updatedItem = listAfter.json?.skills?.find((s) => s.id === first.id);
    assert.equal(updatedItem?.installed, true);
    assert.equal(updatedItem?.installedVersion, first.version);

    const skillsRes = await srv.api('GET', '/api/skills');
    const claudeRec = skillsRes.json?.skills?.find((s) => s.id === first.id);
    assert.ok(claudeRec, 'GET /api/skills 应包含已安装的内置精选技能');
    assert.equal(claudeRec.sourceKind, 'claude');
    assert.equal(claudeRec.audit?.overallRisk, 'safe');
    assert.equal(claudeRec.audit?.stale, false);

    // 3. 修改已装文件后：audit.stale 变为 true；非覆盖重装返回 409 SKILL_NAME_CONFLICT 且文件逐字节不变
    const customMarker = `---\nname: ${first.id}\ndescription: 用户自定义魔改\n---\n自定义内容不可丢失\n`;
    fs.writeFileSync(installedMdPath, customMarker, 'utf8');

    const skillsStale = await srv.api('GET', '/api/skills');
    const staleRec = skillsStale.json?.skills?.find((s) => s.id === first.id);
    assert.equal(staleRec?.audit?.stale, true, '改动已装技能文件后 audit.stale 须翻转为 true');

    const conflictRes = await srv.api('POST', '/api/skills/cn-curated/install', { id: first.id, overwrite: false });
    assert.equal(conflictRes.status, 409, `活跃目录同名且 overwrite=false 应返 409，实际 ${conflictRes.status}`);
    assert.equal(conflictRes.json?.ok, false);
    assert.equal(conflictRes.json?.code, 'SKILL_NAME_CONFLICT');
    assert.ok(Array.isArray(conflictRes.json?.conflicts) && conflictRes.json.conflicts.length === 1);
    assert.equal(conflictRes.json.conflicts[0].id, first.id);
    assert.equal(conflictRes.json.conflicts[0].targetId, first.id);
    assert.equal(conflictRes.json.conflicts[0].existingId, first.id);
    assert.equal(conflictRes.json.conflicts[0].reason, 'exact');
    assert.equal(fs.readFileSync(installedMdPath, 'utf8'), customMarker, '冲突拦截后原文件必须逐字节保持不变');

    // 4. overwrite: true 覆盖成功，且不存在 ID 返 404
    const overwriteRes = await srv.api('POST', '/api/skills/cn-curated/install', { id: first.id, overwrite: true });
    assert.equal(overwriteRes.status, 200);
    assert.equal(overwriteRes.json?.overwritten, true);
    assert.notEqual(fs.readFileSync(installedMdPath, 'utf8'), customMarker, 'overwrite:true 后文件须更新为内置版本');

    const notFoundInst = await srv.api('POST', '/api/skills/cn-curated/install', { id: 'cn-ghost-404' });
    assert.equal(notFoundInst.status, 404);
    assert.equal(notFoundInst.json?.code, 'SKILL_NOT_FOUND');
  });
});

test('T03 [正常/边界·多源 GET /api/skills 兼容、~/.agents/skills/ 只读识别与 cwd 项目技能门禁]', async () => {
  await withIsolatedEnv('t03', { withStub: false }, async ({ runDir, srv }) => {
    writeSkillDir(srv.agentsSkillsDir, 'open-alpha', {
      'SKILL.md': makeSkillMd({ name: 'open-alpha', description: '开放生态技能甲', version: '0.2.0' }),
    });
    writeSkillDir(srv.agentsSkillsDir, 'open-nometa', {
      'SKILL.md': '# 缺少前置元数据的开放生态技能\n正文内容。\n',
    });

    // 准备一个含项目技能的工作区目录
    const projDir = path.join(runDir, 'proj-workspace');
    writeSkillDir(path.join(projDir, '.claude', 'skills'), 'repo-guide', {
      'SKILL.md': makeSkillMd({ name: 'repo-guide', description: '当前项目专属技能', version: '1.0.0' }),
    });

    // 1. 默认 GET /api/skills（不传 cwd）
    const r = await srv.api('GET', '/api/skills');
    assert.equal(r.status, 200);
    assertNoStore(r, 'GET /api/skills');
    assert.deepEqual(r.json?.skills, [], '未导入前 ~/.claude/skills/ 应为空且不被 ~/.agents 污染');
    assert.deepEqual(fs.readdirSync(srv.skillsDir), [], '只读识别绝不可向 ~/.claude/skills/ 自动写入');
    assert.deepEqual(r.json?.projectSkills, [], '未传 cwd 时 projectSkills 须为空数组');

    const agents = r.json?.agentsSkills || [];
    const alpha = agents.find((s) => s.id === 'open-alpha');
    assert.ok(alpha, 'agentsSkills 应列出 open-alpha');
    assert.equal(alpha.name, 'open-alpha');
    assert.equal(alpha.description, '开放生态技能甲');
    assert.equal(alpha.version, '0.2.0');
    assert.equal(alpha.metaMissing, false);
    assert.equal(alpha.sourceKind, 'agents');
    assert.equal(alpha.readOnly, true);
    assert.equal(alpha.symlinkEscape, false);
    assert.equal(alpha.importable, true);
    assert.equal(alpha.syncState, 'not_imported');
    assert.equal(alpha.conflictWith, null);

    const nometa = agents.find((s) => s.id === 'open-nometa');
    assert.ok(nometa, 'agentsSkills 应列出 open-nometa');
    assert.equal(nometa.metaMissing, true, '缺失 frontmatter 须标记 metaMissing: true');
    assert.equal(nometa.readOnly, true);

    // 2. 传入不存在或未通过安全门禁的 cwd -> 仍返 200 且 projectSkills 为空
    const badCwd = await srv.api('GET', `/api/skills?cwd=${encodeURIComponent('/nonexistent-r332-dir/../../etc')}`);
    assert.equal(badCwd.status, 200);
    assert.deepEqual(badCwd.json?.projectSkills, []);

    // 3. 传入存在的工作区绝对路径 cwd -> 仍返 200，projectSkills 若通过门禁则含只读 repo-guide
    const withCwd = await srv.api('GET', `/api/skills?cwd=${encodeURIComponent(projDir)}`);
    assert.equal(withCwd.status, 200);
    assert.ok(Array.isArray(withCwd.json?.projectSkills));
    const projSkill = withCwd.json.projectSkills.find((s) => s.id === 'repo-guide');
    if (projSkill) {
      assert.equal(projSkill.sourceKind, 'project');
      assert.equal(projSkill.readOnly, true);
    }
  });
});

test('T04 [正常·~/.agents/skills/ 体检桥接物理复制、状态翻转（synced/outdated/conflict）与另存共存]', async () => {
  await withIsolatedEnv('t04', { withStub: false }, async ({ srv }) => {
    const openAlphaDir = writeSkillDir(srv.agentsSkillsDir, 'open-alpha', {
      'SKILL.md': makeSkillMd({ name: 'open-alpha', description: '初始版本', version: '1.0.0' }),
      'notes.txt': '配套文本 v1\n',
    });

    // 1. 暂存 open-alpha（体检通过，提交前 ~/.claude/skills/ 零写入）
    const stg = await srv.api('POST', '/api/skills/stage', { sourceType: 'agents', id: 'open-alpha' });
    assert.equal(stg.status, 200, `stage agents 应返 200，实际 ${stg.status}: ${stg.text.slice(0, 300)}`);
    assertNoStore(stg, 'stage agents');
    assert.equal(stg.json?.ok, true);
    assert.equal(stg.json?.sourceType, 'agents');
    assert.equal(stg.json?.overallRisk, 'safe');
    assert.equal(stg.json?.canCommit, true);
    assert.equal(fs.existsSync(path.join(srv.skillsDir, 'open-alpha')), false, 'commit 前不得向 ~/.claude/skills/ 写入');

    // 2. 提交安装 -> 物理复制落盘，syncState === 'synced'
    const cmt = await srv.api('POST', '/api/skills/commit', {
      stageId: stg.json.stageId,
      confirmToken: stg.json.confirmToken,
      selectedIds: ['open-alpha'],
    });
    assert.equal(cmt.status, 200, `commit 应返 200，实际 ${cmt.status}: ${cmt.text.slice(0, 300)}`);
    assertNoStore(cmt, 'commit agents');
    assert.equal(cmt.json?.ok, true);
    assert.deepEqual(cmt.json?.installedIds, ['open-alpha']);

    const copiedDir = path.join(srv.skillsDir, 'open-alpha');
    assert.ok(fs.existsSync(path.join(copiedDir, 'SKILL.md')));
    assert.equal(fs.lstatSync(copiedDir).isSymbolicLink(), false, '必须是物理目录复制，不能是软链');

    const afterSync = await srv.api('GET', '/api/skills');
    assert.equal(afterSync.json?.agentsSkills?.find((s) => s.id === 'open-alpha')?.syncState, 'synced');

    // 3. 修改 ~/.agents/skills/open-alpha 内容 -> syncState 翻转为 'outdated'
    fs.writeFileSync(path.join(openAlphaDir, 'notes.txt'), '配套文本 v2（上游已更新）\n', 'utf8');
    const afterEdit = await srv.api('GET', '/api/skills');
    assert.equal(afterEdit.json?.agentsSkills?.find((s) => s.id === 'open-alpha')?.syncState, 'outdated');

    // 4. 构造不同内容同名冲突（clash-skill）-> 409 不消费票据 -> renameMap 另存无损共存
    const origContent = makeSkillMd({ name: 'clash-skill', description: 'Claude 原有版本' });
    writeSkillDir(srv.skillsDir, 'clash-skill', { 'SKILL.md': origContent });
    writeSkillDir(srv.agentsSkillsDir, 'clash-skill', {
      'SKILL.md': makeSkillMd({ name: 'clash-skill', description: 'Agents 独立版本' }),
    });

    const listClash = await srv.api('GET', '/api/skills');
    const clashEntry = listClash.json?.agentsSkills?.find((s) => s.id === 'clash-skill');
    assert.equal(clashEntry?.syncState, 'conflict');
    assert.equal(clashEntry?.conflictWith, 'clash-skill');

    const stgClash = await srv.api('POST', '/api/skills/stage', { sourceType: 'agents', id: 'clash-skill' });
    assert.equal(stgClash.status, 200);
    assert.equal(stgClash.json?.items?.[0]?.conflict, true);
    assert.equal(stgClash.json?.items?.[0]?.conflictWith, 'clash-skill');

    // 首次不带 overwrite/renameMap -> 409 SKILL_NAME_CONFLICT，不消费票据
    const cmtClash = await srv.api('POST', '/api/skills/commit', {
      stageId: stgClash.json.stageId,
      confirmToken: stgClash.json.confirmToken,
      overwrite: false,
    });
    assert.equal(cmtClash.status, 409);
    assert.equal(cmtClash.json?.code, 'SKILL_NAME_CONFLICT');
    assert.ok(Array.isArray(cmtClash.json?.conflicts) && cmtClash.json.conflicts.length === 1);

    // 使用同一票据 + renameMap 另存为 clash-skill-agents -> 200，原版无损、两者共存
    const cmtRename = await srv.api('POST', '/api/skills/commit', {
      stageId: stgClash.json.stageId,
      confirmToken: stgClash.json.confirmToken,
      renameMap: { 'clash-skill': 'clash-skill-agents' },
    });
    assert.equal(cmtRename.status, 200, `renameMap 重试应返 200，实际 ${cmtRename.status}: ${cmtRename.text.slice(0, 300)}`);
    assert.deepEqual(cmtRename.json?.installedIds, ['clash-skill-agents']);
    assert.equal(cmtRename.json?.installed?.[0]?.sourceId, 'clash-skill');
    assert.equal(cmtRename.json?.installed?.[0]?.targetId, 'clash-skill-agents');
    assert.equal(fs.readFileSync(path.join(srv.skillsDir, 'clash-skill', 'SKILL.md'), 'utf8'), origContent, '原版技能必须逐字节无损');
    assert.ok(fs.existsSync(path.join(srv.skillsDir, 'clash-skill-agents', 'SKILL.md')), '另存技能须成功落盘');
  });
});

test('T05 [反向·开放生态顶层/深层软链逃逸防护与 POST /api/skills/agents/delete 安全解链]', async () => {
  await withIsolatedEnv('t05', { withStub: false }, async ({ runDir, srv }) => {
    // 准备外部敏感目录
    const victimDir = path.join(runDir, 'external-victim');
    fs.mkdirSync(victimDir, { recursive: true });
    const victimFile = path.join(victimDir, 'secret.txt');
    fs.writeFileSync(victimFile, 'DO_NOT_DELETE_EXTERNAL_DATA\n', 'utf8');
    fs.writeFileSync(path.join(victimDir, 'SKILL.md'), makeSkillMd({ name: 'victim' }), 'utf8');

    // 1. 顶层软链逃逸
    const topLink = path.join(srv.agentsSkillsDir, 'evil-top-link');
    fs.symlinkSync(victimDir, topLink);

    // 2. 深层藏匿软链
    const deepDir = writeSkillDir(srv.agentsSkillsDir, 'evil-deep-link', {
      'SKILL.md': makeSkillMd({ name: 'evil-deep-link', description: '深层藏匿软链' }),
    });
    fs.mkdirSync(path.join(deepDir, 'helpers'), { recursive: true });
    fs.symlinkSync(victimFile, path.join(deepDir, 'helpers', 'leak.txt'));

    // 3. 普通开放目录 + 已同步的 Claude 副本（验证删除开放目录不影响 Claude 副本）
    writeSkillDir(srv.agentsSkillsDir, 'normal-open', {
      'SKILL.md': makeSkillMd({ name: 'normal-open', description: '普通开放技能' }),
    });
    writeSkillDir(srv.skillsDir, 'normal-open', {
      'SKILL.md': makeSkillMd({ name: 'normal-open', description: 'Claude 已保留副本' }),
    });

    // GET /api/skills 必须标记顶层软链 symlinkEscape: true, importable: false
    const list = await srv.api('GET', '/api/skills');
    const topItem = list.json?.agentsSkills?.find((s) => s.id === 'evil-top-link');
    assert.ok(topItem, 'agentsSkills 应展示顶层软链告警项');
    assert.equal(topItem.symlinkEscape, true);
    assert.equal(topItem.importable, false);

    // 对顶层软链调 stage / audit -> 422 SKILL_SYMLINK_ESCAPE
    const stgTop = await srv.api('POST', '/api/skills/stage', { sourceType: 'agents', id: 'evil-top-link' });
    assert.equal(stgTop.status, 422, `顶层软链 stage 应返 422，实际 ${stgTop.status}`);
    assert.equal(stgTop.json?.code, 'SKILL_SYMLINK_ESCAPE');

    const audTop = await srv.api('POST', '/api/skills/audit', { scope: 'agents', id: 'evil-top-link' });
    assert.equal(audTop.status, 422, `顶层软链 audit 应返 422，实际 ${audTop.status}`);
    assert.equal(audTop.json?.code, 'SKILL_SYMLINK_ESCAPE');

    // 对深层藏匿软链调 stage -> 检出 struct-symlink-escape 且 hardBlocked: true、canCommit: false
    const stgDeep = await srv.api('POST', '/api/skills/stage', { sourceType: 'agents', id: 'evil-deep-link' });
    assert.equal(stgDeep.status, 200, `深层软链应经扫描报告阻断返 200，实际 ${stgDeep.status}: ${stgDeep.text.slice(0, 300)}`);
    const deepItem = stgDeep.json?.items?.[0];
    assert.equal(deepItem?.hardBlocked, true, '深层软链须标 hardBlocked: true');
    assert.equal(deepItem?.canCommit, false);
    assert.ok(
      (deepItem?.report?.findings || []).some((f) => f.ruleId === 'struct-symlink-escape'),
      '深层软链必须命中 struct-symlink-escape',
    );
    // 即使携带 acknowledgeCritical: true 强制 commit 也永不可绕过
    const forceCmt = await srv.api('POST', '/api/skills/commit', {
      stageId: stgDeep.json.stageId,
      confirmToken: stgDeep.json.confirmToken,
      acknowledgedHighRisk: true,
      acknowledgeCritical: true,
    });
    assert.equal(forceCmt.status, 403);
    assert.equal(forceCmt.json?.code, 'SKILL_CRITICAL_BLOCKED');

    // POST /api/skills/agents/delete 移除顶层软链 -> 仅删链接自身，外部目录完好无损
    const delLink = await srv.api('POST', '/api/skills/agents/delete', { id: 'evil-top-link' });
    assert.equal(delLink.status, 200);
    assertNoStore(delLink, 'agents/delete symlink');
    assert.equal(delLink.json?.ok, true);
    assert.equal(delLink.json?.id, 'evil-top-link');
    assert.equal(delLink.json?.unlinkedSymlink, true);
    assert.equal(fs.existsSync(topLink), false, '软链自身须已移除');
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'DO_NOT_DELETE_EXTERNAL_DATA\n', '外部目标目录与文件绝不可被删除');

    // 移除普通开放技能 -> unlinkedSymlink: false，不影响 ~/.claude/skills/normal-open
    const delNormal = await srv.api('POST', '/api/skills/agents/delete', { id: 'normal-open' });
    assert.equal(delNormal.status, 200);
    assert.equal(delNormal.json?.unlinkedSymlink, false);
    assert.equal(fs.existsSync(path.join(srv.agentsSkillsDir, 'normal-open')), false);
    assert.ok(fs.existsSync(path.join(srv.skillsDir, 'normal-open', 'SKILL.md')), '删除开放目录不可波及 Claude 已复制技能');

    // 404 与 400
    const del404 = await srv.api('POST', '/api/skills/agents/delete', { id: 'no-such-agent-skill' });
    assert.equal(del404.status, 404);
    assert.equal(del404.json?.code, 'SKILL_NOT_FOUND');

    const delBad = await srv.api('POST', '/api/skills/agents/delete', { id: '../escape' });
    assert.equal(delBad.status, 400);
    assert.equal(delBad.json?.code, 'SKILL_INVALID_ID');
  });
});

test('T06 [正常/边界·inline_md 导入、缺失元数据标记、DELETE 幂等清理与 512 KiB 上限]', async () => {
  await withIsolatedEnv('t06', { withStub: false }, async ({ srv }) => {
    // 1. 合法 inline_md 暂存 -> 验证票据结构与暂存隔离性
    const stg = await srv.api('POST', '/api/skills/stage', {
      sourceType: 'inline_md',
      id: 'clean-note',
      content: makeSkillMd({ name: 'clean-note', description: '良性会议纪要助手', version: '1.0.0' }),
    });
    assert.equal(stg.status, 200, `inline_md 暂存应返 200，实际 ${stg.status}: ${stg.text.slice(0, 300)}`);
    assertNoStore(stg, 'stage inline_md');
    assert.equal(stg.json?.ok, true);
    assert.equal(stg.json?.sourceType, 'inline_md');
    assert.match(String(stg.json?.confirmToken || ''), /^[0-9a-f]{64}$/i, 'confirmToken 须为 64 位 hex');
    assert.equal(stg.json?.policy?.criticalBlocked, false);
    assert.equal(stg.json?.overallRisk, 'safe');
    assert.equal(stg.json?.canCommit, true);
    const item = stg.json?.items?.[0];
    assert.equal(item?.id, 'clean-note');
    assert.equal(item?.metaMissing, false);
    assert.match(String(item?.contentDigest || ''), /^[0-9a-f]{64}$/i, 'contentDigest 须为 64 位 sha256 hex');
    assert.equal(item?.report?.overallRisk, 'safe');
    assert.equal(item?.report?.riskScore, 0);
    assert.equal(item?.report?.totalFindingsCount, 0);

    // 暂存期间不得出现在 GET /api/skills 与磁盘
    const skillsDuring = await srv.api('GET', '/api/skills');
    assert.equal(skillsDuring.json?.skills?.some((s) => s.id === 'clean-note'), false);
    assert.equal(fs.existsSync(path.join(srv.skillsDir, 'clean-note')), false);

    // 2. DELETE /api/skills/stage/:stageId 清理与二次幂等调用
    const del1 = await srv.api('DELETE', `/api/skills/stage/${encodeURIComponent(stg.json.stageId)}`);
    assert.equal(del1.status, 200);
    assertNoStore(del1, 'DELETE stage');
    assert.equal(del1.json?.ok, true);
    assert.equal(del1.json?.stageId, stg.json.stageId);
    assert.equal(del1.json?.cleaned, true);

    const del2 = await srv.api('DELETE', `/api/skills/stage/${encodeURIComponent(stg.json.stageId)}`);
    assert.equal(del2.status, 200);
    assert.equal(del2.json?.ok, true);
    assert.equal(del2.json?.cleaned, false, '重复删除已清理会话须幂等返 cleaned: false');

    // 已清理会话再 commit -> 404 SKILL_STAGE_NOT_FOUND
    const cmtAfterDel = await srv.api('POST', '/api/skills/commit', {
      stageId: stg.json.stageId,
      confirmToken: stg.json.confirmToken,
    });
    assert.equal(cmtAfterDel.status, 404);
    assert.equal(cmtAfterDel.json?.code, 'SKILL_STAGE_NOT_FOUND');

    // 非法格式 stageId -> 400 SKILL_INVALID_INPUT
    const delBad = await srv.api('DELETE', `/api/skills/stage/${encodeURIComponent('not-a-valid!stage')}`);
    assert.equal(delBad.status, 400);
    assert.equal(delBad.json?.code, 'SKILL_INVALID_INPUT');

    // 3. 无 frontmatter 的 inline_md -> metaMissing: true，但不拉升风险且 0 findings
    const noMeta = await srv.api('POST', '/api/skills/stage', {
      sourceType: 'inline_md',
      id: 'no-meta-note',
      content: '# 仅正文无前置元数据\n这是一段普通提示词，帮我把表格整理清晰。\n',
    });
    assert.equal(noMeta.status, 200);
    assert.equal(noMeta.json?.items?.[0]?.metaMissing, true);
    assert.equal(noMeta.json?.items?.[0]?.report?.overallRisk, 'safe');
    assert.equal(noMeta.json?.items?.[0]?.report?.totalFindingsCount, 0);

    // 4. 超过 512 KiB -> 400 SKILL_INVALID_INPUT
    const tooBig = await srv.api('POST', '/api/skills/stage', {
      sourceType: 'inline_md',
      id: 'huge-inline',
      content: 'a'.repeat(512 * 1024 + 256),
    });
    assert.equal(tooBig.status, 400);
    assert.equal(tooBig.json?.code, 'SKILL_INVALID_INPUT');
  });
});
