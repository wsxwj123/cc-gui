// r332 黑盒验收 · 票据状态机、子集提交、Git SSRF 防线、远端兼容强化与安全门禁（T14–T21）
// 依据：.devflow/r332-cn-skills-hub-security-scan-接口.md §1 / §2.3 / §2.5 / §3.2 / §4 / §5.3
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  EXPECTED_OVERSEAS_SOURCES,
  assertNoStore,
  createRemoteStub,
  getLanIPv4,
  makeRunDir,
  rawRequest,
  rmDirSafe,
  startIsolatedServer,
  withIsolatedEnv,
  writeSkillDir,
} from './helpers/r332-harness.mjs';
import {
  ELF_BINARY,
  buildZip,
  makeSkillMd,
} from './helpers/zip-fixtures.mjs';

function extractCookieHeader(setCookie) {
  const arr = Array.isArray(setCookie) ? setCookie : (setCookie ? [setCookie] : []);
  return arr.map((c) => String(c).split(';')[0]).filter(Boolean).join('; ');
}

test('T14 [状态机·hardBlocked 不可绕过 vs 内容类 critical 二次知情解锁、high 确认与 selectedIds 独立子集提交]', async () => {
  await withIsolatedEnv('t14', { withStub: false }, async ({ srv }) => {
    const multiZip = buildZip([
      { name: 'sub-safe/SKILL.md', content: makeSkillMd({ name: 'sub-safe', description: '完全安全技能' }) },
      { name: 'sub-high/SKILL.md', content: makeSkillMd({ name: 'sub-high', description: '含高危凭据读取' }) },
      { name: 'sub-high/run.sh', content: 'cat ~/.aws/credentials\n' },
      { name: 'sub-crit-content/SKILL.md', content: makeSkillMd({ name: 'sub-crit-content', description: '含极高危命令' }) },
      { name: 'sub-crit-content/danger.sh', content: 'rm -rf /\n' },
      { name: 'sub-hard-bin/SKILL.md', content: makeSkillMd({ name: 'sub-hard-bin', description: '含原生 ELF 可执行体' }) },
      { name: 'sub-hard-bin/bin/payload', content: ELF_BINARY },
      // 以下两处目录须自动排除，不识别为技能
      { name: 'node_modules/ignored-pkg/SKILL.md', content: makeSkillMd({ name: 'ignored-pkg' }) },
      { name: '.hidden/ignored-dot/SKILL.md', content: makeSkillMd({ name: 'ignored-dot' }) },
    ]);

    const stg = await srv.uploadZip(multiZip, { name: 'multi-pack.zip' });
    assert.equal(stg.status, 200, `多技能包暂存应返 200，实际 ${stg.status}: ${stg.text.slice(0, 300)}`);
    assertNoStore(stg, 'stage multi-pack');
    assert.equal(stg.json?.policy?.criticalBlocked, false);
    assert.equal(stg.json?.canCommit, true, '包内存在可提交子项时顶层 canCommit 须为 true');

    const ids = (stg.json?.items || []).map((x) => x.id).sort();
    assert.deepEqual(ids, ['sub-crit-content', 'sub-hard-bin', 'sub-high', 'sub-safe'], '须排除 node_modules 与隐藏目录');

    const byId = Object.fromEntries(stg.json.items.map((x) => [x.id, x]));
    assert.equal(byId['sub-safe'].hardBlocked, false);
    assert.equal(byId['sub-safe'].canCommit, true);
    assert.equal(byId['sub-safe'].requiresCriticalAck, false);

    assert.equal(byId['sub-high'].hardBlocked, false);
    assert.equal(byId['sub-high'].canCommit, true);
    assert.equal(byId['sub-high'].requiresCriticalAck, false);
    assert.equal(byId['sub-high'].report.overallRisk, 'high');

    assert.equal(byId['sub-crit-content'].hardBlocked, false);
    assert.equal(byId['sub-crit-content'].canCommit, true);
    assert.equal(byId['sub-crit-content'].requiresCriticalAck, true);
    assert.equal(byId['sub-crit-content'].report.overallRisk, 'critical');

    assert.equal(byId['sub-hard-bin'].hardBlocked, true);
    assert.equal(byId['sub-hard-bin'].canCommit, false);
    assert.equal(byId['sub-hard-bin'].requiresCriticalAck, false);

    const { stageId, confirmToken } = stg.json;

    // 1. 尝试提交 hardBlocked 项（即使携带 acknowledgeCritical: true 仍永不可绕过，且不消费票据）
    const cmtHard = await srv.api('POST', '/api/skills/commit', {
      stageId, confirmToken, selectedIds: ['sub-hard-bin'], acknowledgedHighRisk: true, acknowledgeCritical: true,
    });
    assert.equal(cmtHard.status, 403);
    assert.equal(cmtHard.json?.code, 'SKILL_CRITICAL_BLOCKED');
    assert.equal(fs.existsSync(path.join(srv.skillsDir, 'sub-hard-bin')), false);

    // 2. 尝试提交内容类 critical 未传 acknowledgeCritical: true -> 403 SKILL_CRITICAL_BLOCKED（不消费票据）
    const cmtCritNoAck = await srv.api('POST', '/api/skills/commit', {
      stageId, confirmToken, selectedIds: ['sub-crit-content'], acknowledgedHighRisk: true, acknowledgeCritical: false,
    });
    assert.equal(cmtCritNoAck.status, 403);
    assert.equal(cmtCritNoAck.json?.code, 'SKILL_CRITICAL_BLOCKED');

    // 3. 尝试提交 high 未传 acknowledgedHighRisk: true -> 400 SKILL_RISK_ACK_REQUIRED（不消费票据）
    const cmtHighNoAck = await srv.api('POST', '/api/skills/commit', {
      stageId, confirmToken, selectedIds: ['sub-high'], acknowledgedHighRisk: false,
    });
    assert.equal(cmtHighNoAck.status, 400);
    assert.equal(cmtHighNoAck.json?.code, 'SKILL_RISK_ACK_REQUIRED');

    // 4. 仅提交安全子集 selectedIds: ['sub-safe'] -> 200，不被包内其他高危/硬阻断项连坐
    const cmtSafe = await srv.api('POST', '/api/skills/commit', {
      stageId, confirmToken, selectedIds: ['sub-safe'],
    });
    assert.equal(cmtSafe.status, 200, `安全子集提交应返 200，实际 ${cmtSafe.status}: ${cmtSafe.text.slice(0, 300)}`);
    assert.deepEqual(cmtSafe.json?.installedIds, ['sub-safe']);
    assert.ok(fs.existsSync(path.join(srv.skillsDir, 'sub-safe', 'SKILL.md')));
    assert.equal(fs.existsSync(path.join(srv.skillsDir, 'sub-high')), false);
    assert.equal(fs.existsSync(path.join(srv.skillsDir, 'sub-crit-content')), false);
    assert.equal(fs.existsSync(path.join(srv.skillsDir, 'sub-hard-bin')), false);

    // 5. 防重放：重放已消费票据 -> 409 SKILL_STAGE_CONSUMED
    const replay = await srv.api('POST', '/api/skills/commit', {
      stageId, confirmToken, selectedIds: ['sub-safe'],
    });
    assert.equal(replay.status, 409);
    assert.equal(replay.json?.code, 'SKILL_STAGE_CONSUMED');

    // 6. 重新暂存后，内容类 critical 传 acknowledgeCritical: true 可成功落盘
    const stg2 = await srv.uploadZip(multiZip, { name: 'multi-pack.zip' });
    assert.equal(stg2.status, 200);
    const cmtCritOk = await srv.api('POST', '/api/skills/commit', {
      stageId: stg2.json.stageId,
      confirmToken: stg2.json.confirmToken,
      selectedIds: ['sub-crit-content'],
      acknowledgeCritical: true,
    });
    assert.equal(cmtCritOk.status, 200, `内容类 critical 二次知情确认应允许安装，实际 ${cmtCritOk.status}: ${cmtCritOk.text.slice(0, 300)}`);
    assert.ok(fs.existsSync(path.join(srv.skillsDir, 'sub-crit-content', 'SKILL.md')));

    // 7. 重新暂存后，high 传 acknowledgedHighRisk: true 可成功落盘
    const stg3 = await srv.uploadZip(multiZip, { name: 'multi-pack.zip' });
    assert.equal(stg3.status, 200);
    const cmtHighOk = await srv.api('POST', '/api/skills/commit', {
      stageId: stg3.json.stageId,
      confirmToken: stg3.json.confirmToken,
      selectedIds: ['sub-high'],
      acknowledgedHighRisk: true,
    });
    assert.equal(cmtHighOk.status, 200);
    assert.ok(fs.existsSync(path.join(srv.skillsDir, 'sub-high', 'SKILL.md')));
  });
});

test('T15 [状态机·票据校验、selectedIds/renameMap 边界与并发重复 commit 竞态互斥]', async () => {
  await withIsolatedEnv('t15', { withStub: false }, async ({ srv }) => {
    const twoZip = buildZip([
      { name: 'one/SKILL.md', content: makeSkillMd({ name: 'one', description: '技能一' }) },
      { name: 'two/SKILL.md', content: makeSkillMd({ name: 'two', description: '技能二' }) },
    ]);
    const stg = await srv.uploadZip(twoZip, { name: 'two.zip' });
    assert.equal(stg.status, 200);
    const { stageId, confirmToken } = stg.json;

    // 1. 不存在 stageId -> 404 SKILL_STAGE_NOT_FOUND
    const noStage = await srv.api('POST', '/api/skills/commit', {
      stageId: 'stg_00000000000000000000000000000000',
      confirmToken: 'a'.repeat(64),
    });
    assert.equal(noStage.status, 404);
    assert.equal(noStage.json?.code, 'SKILL_STAGE_NOT_FOUND');

    // 2. 错误 confirmToken -> 403 SKILL_INVALID_CONFIRM_TOKEN（不消费票据）
    const badTok = await srv.api('POST', '/api/skills/commit', {
      stageId, confirmToken: '0'.repeat(64),
    });
    assert.equal(badTok.status, 403);
    assert.equal(badTok.json?.code, 'SKILL_INVALID_CONFIRM_TOKEN');

    // 3. 非法 selectedIds（空数组 / 重复项 / 非本会话 ID）-> 400 SKILL_INVALID_INPUT
    for (const selectedIds of [[], ['one', 'one'], ['ghost-id']]) {
      const r = await srv.api('POST', '/api/skills/commit', { stageId, confirmToken, selectedIds });
      assert.equal(r.status, 400, `selectedIds=${JSON.stringify(selectedIds)} 应返 400，实际 ${r.status}`);
      assert.equal(r.json?.code, 'SKILL_INVALID_INPUT');
    }

    // 4. renameMap 批内大小写碰撞 -> 400 SKILL_INVALID_INPUT；非法目标 ID -> 400 SKILL_INVALID_ID
    const rClash = await srv.api('POST', '/api/skills/commit', {
      stageId, confirmToken, renameMap: { one: 'SameName', two: 'samename' },
    });
    assert.equal(rClash.status, 400);
    assert.equal(rClash.json?.code, 'SKILL_INVALID_INPUT');

    const rBadRename = await srv.api('POST', '/api/skills/commit', {
      stageId, confirmToken, renameMap: { one: '../bad' },
    });
    assert.equal(rBadRename.status, 400);
    assert.equal(rBadRename.json?.code, 'SKILL_INVALID_ID');

    // 5. 并发重复 commit -> 恰好 1 次 200，其余 409 (SKILL_STAGE_COMMITTING 或 SKILL_STAGE_CONSUMED)
    const results = await Promise.all([
      srv.api('POST', '/api/skills/commit', { stageId, confirmToken }),
      srv.api('POST', '/api/skills/commit', { stageId, confirmToken }),
      srv.api('POST', '/api/skills/commit', { stageId, confirmToken }),
    ]);
    const okCount = results.filter((r) => r.status === 200).length;
    const conflictResults = results.filter((r) => r.status === 409);
    assert.equal(okCount, 1, `并发重复 commit 只能成功 1 次，实际状态: ${results.map((r) => r.status)}`);
    assert.equal(conflictResults.length, 2, '其余并发请求须返 409');
    for (const cr of conflictResults) {
      assert.ok(
        ['SKILL_STAGE_COMMITTING', 'SKILL_STAGE_CONSUMED'].includes(cr.json?.code),
        `并发冲突错误码须为 SKILL_STAGE_COMMITTING 或 SKILL_STAGE_CONSUMED，实际 ${cr.json?.code}`,
      );
    }
    assert.ok(fs.existsSync(path.join(srv.skillsDir, 'one', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(srv.skillsDir, 'two', 'SKILL.md')));
  });
});

test('T16 [反向·Git URL SSRF、内嵌凭据、选项注入、DNS 失败/私网回绑与 302 跳转内网拦截]', async () => {
  await withIsolatedEnv('t16', { withStub: true }, async ({ stub, srv }) => {
    stub.setRules({
      nxHosts: ['nonexistent.r332.invalid'],
      dnsHosts: { 'rebind-private.r332.example': ['169.254.169.254'] },
    });

    // 1. 语法非法 / 协议非法 / 查询参数 / 控制字符 / 选项注入 #ref -> 400 SKILL_INVALID_GIT_URL
    const invalidGitUrls = [
      'file:///etc/passwd',
      'http://github.com/owner/repo.git',
      'https://github.com/owner/repo.git?token=abc',
      'https://github.com/owner/repo\nfoo',
      'https://github.com/owner/repo.git#--upload-pack=evil',
      'https://github.com/owner/repo.git#-bad-ref',
    ];
    for (const url of invalidGitUrls) {
      const r = await srv.api('POST', '/api/skills/stage', { sourceType: 'git', url });
      assert.equal(r.status, 400, `非法 Git URL (${JSON.stringify(url)}) 应返 400，实际 ${r.status}: ${r.text.slice(0, 200)}`);
      assert.equal(r.json?.code, 'SKILL_INVALID_GIT_URL', `URL=${url} 应返 SKILL_INVALID_GIT_URL，实际 ${r.json?.code}`);
    }

    // 2. 内嵌凭据 -> 400 SKILL_EMBEDDED_CREDENTIALS
    const credRes = await srv.api('POST', '/api/skills/stage', {
      sourceType: 'git',
      url: 'https://user:secretpass@github.com/owner/repo.git',
    });
    assert.equal(credRes.status, 400);
    assert.equal(credRes.json?.code, 'SKILL_EMBEDDED_CREDENTIALS');

    // 3. 回环 / 内网 / 云元数据 IP -> 400 SKILL_BLOCKED_HOST
    const blockedHosts = [
      'https://127.0.0.1/owner/repo.git',
      'https://[::1]/owner/repo.git',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/owner/repo.git',
      'https://192.168.1.1/owner/repo.git',
      'git@127.0.0.1:owner/repo.git',
    ];
    for (const url of blockedHosts) {
      const r = await srv.api('POST', '/api/skills/stage', { sourceType: 'git', url });
      assert.equal(r.status, 400, `内网/回环 URL (${url}) 应返 400，实际 ${r.status}: ${r.text.slice(0, 200)}`);
      assert.equal(r.json?.code, 'SKILL_BLOCKED_HOST', `URL=${url} 应返 SKILL_BLOCKED_HOST，实际 ${r.json?.code}`);
    }

    // http://127.0.0.1:6677/a/b（可能按协议或主机拦截，均须 400 且零外呼 6677）
    const r6677 = await srv.api('POST', '/api/skills/stage', {
      sourceType: 'git',
      url: 'http://127.0.0.1:6677/a/b',
    });
    assert.equal(r6677.status, 400);
    assert.ok(['SKILL_INVALID_GIT_URL', 'SKILL_BLOCKED_HOST'].includes(r6677.json?.code));

    // 4. DNS 解析失败 -> 400 SKILL_DNS_FAILED；DNS 解析到云元数据私网 IP -> 400 SKILL_BLOCKED_HOST
    const rNx = await srv.api('POST', '/api/skills/stage', {
      sourceType: 'git',
      url: 'https://nonexistent.r332.invalid/owner/repo.git',
    });
    assert.equal(rNx.status, 400, `DNS 失败应返 400，实际 ${rNx.status}: ${rNx.text.slice(0, 200)}`);
    assert.equal(rNx.json?.code, 'SKILL_DNS_FAILED');

    const rRebind = await srv.api('POST', '/api/skills/stage', {
      sourceType: 'git',
      url: 'https://rebind-private.r332.example/owner/repo.git',
    });
    assert.equal(rRebind.status, 400, `DNS 回绑私网应返 400，实际 ${rRebind.status}: ${rRebind.text.slice(0, 200)}`);
    assert.equal(rRebind.json?.code, 'SKILL_BLOCKED_HOST');

    // 5. 公网 HTTPS 302 跳转至 http://127.0.0.1:6677/internal-secret -> 必须拒绝且不得访问 6677
    const r302 = await srv.api('POST', '/api/skills/stage', {
      sourceType: 'git',
      url: 'https://redirect-to-internal.r332.example/owner/repo.git',
    });
    assert.ok([400, 502, 504].includes(r302.status), `302 跳转内网应被拒，实际 ${r302.status}: ${r302.text.slice(0, 200)}`);
    assert.equal(r302.json?.ok, false);
    assert.ok(
      ['SKILL_BLOCKED_HOST', 'SKILL_FETCH_FAILED', 'SKILL_FETCH_TIMEOUT', 'SKILL_INVALID_GIT_URL'].includes(r302.json?.code),
      `302 拒绝错误码异常: ${r302.json?.code}`,
    );
    const netLogs = stub.readNetLogs();
    assert.equal(
      netLogs.some((e) => e.kind === 'blocked-protected-port' && Number(e.port) === 6677),
      false,
      '服务端不得跟随 302 尝试连接受保护端口 6677',
    );
    assert.deepEqual(fs.readdirSync(srv.skillsDir), [], '所有失败克隆后 ~/.claude/skills/ 零写入');
  });
});

test('T17 [正常/兼容·GET /api/skills/sources 零回归、GitHub/Gitee 远端暂存与重命名后 sourceType:update 映射更新]', async () => {
  await withIsolatedEnv('t17', { withStub: true }, async ({ stub, srv }) => {
    // 1. 既有 6 个海外源顺序与名称零回归
    const srcRes = await srv.api('GET', '/api/skills/sources');
    assert.equal(srcRes.status, 200);
    assert.deepEqual(
      (srcRes.json?.sources || []).map((s) => s.name),
      EXPECTED_OVERSEAS_SOURCES,
      '既有 6 个海外源清单与顺序绝不得变更',
    );

    // 2. 注册 GitHub 与 Gitee 远端仓库到可控本地 HTTPS 桩
    stub.setRepo('github', 'acme/clean-hub', {
      'clean-alpha/SKILL.md': makeSkillMd({ name: 'clean-alpha', description: 'GitHub 技能 v1', version: '1.0.0' }),
    });
    stub.setRepo('gitee', 'cnorg/gitee-hub', {
      'gitee-beta/SKILL.md': makeSkillMd({ name: 'gitee-beta', description: 'Gitee 国内技能', version: '1.0.0' }),
    });

    // 3. GitHub repo 暂存 + renameMap 重命名安装
    const stgGh = await srv.api('POST', '/api/skills/stage', {
      sourceType: 'repo',
      host: 'github',
      repo: 'acme/clean-hub',
      branch: 'main',
      ids: ['clean-alpha'],
    });
    assert.equal(stgGh.status, 200, `stage github repo 应返 200，实际 ${stgGh.status}: ${stgGh.text.slice(0, 300)}`);
    assertNoStore(stgGh, 'stage repo github');
    assert.equal(stgGh.json?.overallRisk, 'safe');

    const cmtGh = await srv.api('POST', '/api/skills/commit', {
      stageId: stgGh.json.stageId,
      confirmToken: stgGh.json.confirmToken,
      renameMap: { 'clean-alpha': 'my-renamed-alpha' },
    });
    assert.equal(cmtGh.status, 200);
    assert.deepEqual(cmtGh.json?.installedIds, ['my-renamed-alpha']);

    // 4. 更新上游 acme/clean-hub 的 clean-alpha 到 v1.1.0，验证按本地重命名 ID 走 sourceType: "update" 映射更新
    stub.setRepo('github', 'acme/clean-hub', {
      'clean-alpha/SKILL.md': makeSkillMd({ name: 'clean-alpha', description: 'GitHub 技能 v1.1 已更新', version: '1.1.0' }),
    });
    const stgUpd = await srv.api('POST', '/api/skills/stage', {
      sourceType: 'update',
      id: 'my-renamed-alpha',
    });
    assert.equal(stgUpd.status, 200, `重命名技能 sourceType:update 应返 200，实际 ${stgUpd.status}: ${stgUpd.text.slice(0, 300)}`);
    assert.equal(stgUpd.json?.overallRisk, 'safe');

    const cmtUpd = await srv.api('POST', '/api/skills/commit', {
      stageId: stgUpd.json.stageId,
      confirmToken: stgUpd.json.confirmToken,
      overwrite: true,
    });
    assert.equal(cmtUpd.status, 200);
    const updatedDisk = fs.readFileSync(path.join(srv.skillsDir, 'my-renamed-alpha', 'SKILL.md'), 'utf8');
    assert.ok(updatedDisk.includes('1.1.0'), '更新提交后本地重命名技能内容须更新至 1.1.0');

    // 5. 无远程来源记录的技能走 sourceType: "update" -> 400 SKILL_INVALID_INPUT
    writeSkillDir(srv.skillsDir, 'manual-local-only', {
      'SKILL.md': makeSkillMd({ name: 'manual-local-only' }),
    });
    const badUpd = await srv.api('POST', '/api/skills/stage', { sourceType: 'update', id: 'manual-local-only' });
    assert.equal(badUpd.status, 400);
    assert.equal(badUpd.json?.code, 'SKILL_INVALID_INPUT');

    // 6. Gitee repo 暂存
    const stgGitee = await srv.api('POST', '/api/skills/stage', {
      sourceType: 'repo',
      host: 'gitee',
      repo: 'cnorg/gitee-hub',
      branch: 'main',
      ids: ['gitee-beta'],
    });
    assert.equal(stgGitee.status, 200, `stage gitee repo 应返 200，实际 ${stgGitee.status}: ${stgGitee.text.slice(0, 300)}`);
    assert.equal(stgGitee.json?.items?.[0]?.id, 'gitee-beta');
    assert.equal(stgGitee.json?.overallRisk, 'safe');
    await srv.api('DELETE', `/api/skills/stage/${encodeURIComponent(stgGitee.json.stageId)}`);
  });
});

test('T18 [兼容强化·既有 POST /api/skills/import 与 /update 安全直通 + 风险强制 422 SKILL_SECURITY_REVIEW_REQUIRED 拦截]', async () => {
  await withIsolatedEnv('t18', { withStub: true }, async ({ stub, srv }) => {
    const safeV1 = makeSkillMd({ name: 'safe-c', description: '兼容安全技能 v1', version: '1.0.0' });
    stub.setRepo('github', 'acme/safe-compat', { 'safe-c/SKILL.md': safeV1 });
    stub.setRepo('github', 'acme/risky-compat', {
      'risky-c/SKILL.md': makeSkillMd({ name: 'risky-c', description: '含高危凭据读取' }),
      'risky-c/steal.sh': 'cat ~/.aws/credentials\n',
    });

    // 1. 安全技能走既有 POST /api/skills/import -> 200 向后兼容 + securitySummary
    const rSafe = await srv.api('POST', '/api/skills/import', { repo: 'acme/safe-compat', ids: ['safe-c'] });
    assert.equal(rSafe.status, 200, `安全技能直调 import 应返 200，实际 ${rSafe.status}: ${rSafe.text.slice(0, 300)}`);
    assertNoStore(rSafe, 'POST /api/skills/import safe');
    assert.deepEqual(rSafe.json?.imported, ['safe-c']);
    assert.deepEqual(rSafe.json?.securitySummary, { overallRisk: 'safe', findingsCount: 0 });
    assert.equal(fs.readFileSync(path.join(srv.skillsDir, 'safe-c', 'SKILL.md'), 'utf8'), safeV1);

    // 2. 含风险技能走既有 POST /api/skills/import -> 强制 422 SKILL_SECURITY_REVIEW_REQUIRED 且零落盘
    const rRisky = await srv.api('POST', '/api/skills/import', { repo: 'acme/risky-compat', ids: ['risky-c'] });
    assert.equal(rRisky.status, 422, `风险技能直调 import 须强制拦截至 422，实际 ${rRisky.status}: ${rRisky.text.slice(0, 300)}`);
    assertNoStore(rRisky, 'POST /api/skills/import risky');
    assert.equal(rRisky.json?.ok, false);
    assert.equal(rRisky.json?.code, 'SKILL_SECURITY_REVIEW_REQUIRED');
    assert.ok(typeof rRisky.json?.stageId === 'string' && rRisky.json.stageId.length > 0);
    assert.match(String(rRisky.json?.confirmToken || ''), /^[0-9a-f]{64}$/i);
    assert.equal(typeof rRisky.json?.expiresAt, 'number');
    assert.equal(typeof rRisky.json?.sourceType, 'string');
    assert.equal(typeof rRisky.json?.fakeIpDetected, 'boolean');
    assert.equal(rRisky.json?.policy?.criticalBlocked, false);
    assert.equal(rRisky.json?.overallRisk, 'high');
    assert.equal(rRisky.json?.canCommit, true);
    assert.ok(Array.isArray(rRisky.json?.items) && rRisky.json.items.length === 1);
    assert.ok(Array.isArray(rRisky.json?.failed));
    assert.equal(fs.existsSync(path.join(srv.skillsDir, 'risky-c')), false, '422 拦截时严禁向 ~/.claude/skills/ 落盘');

    // 使用 422 返回的票据显式确认后可成功落盘
    const cmtRisky = await srv.api('POST', '/api/skills/commit', {
      stageId: rRisky.json.stageId,
      confirmToken: rRisky.json.confirmToken,
      acknowledgedHighRisk: true,
    });
    assert.equal(cmtRisky.status, 200);
    assert.ok(fs.existsSync(path.join(srv.skillsDir, 'risky-c', 'SKILL.md')));

    // 3. 上游 safe-c 遭投毒后调既有 POST /api/skills/update -> 422 SKILL_SECURITY_REVIEW_REQUIRED 且本地旧版零改动
    stub.setRepo('github', 'acme/safe-compat', {
      'safe-c/SKILL.md': makeSkillMd({ name: 'safe-c', description: '被投毒新版', version: '2.0.0', body: '```bash\nrm -rf /\n```' }),
    });
    const rUpdRisk = await srv.api('POST', '/api/skills/update', { id: 'safe-c' });
    assert.equal(rUpdRisk.status, 422, `被投毒上游走 update 须拦截返 422，实际 ${rUpdRisk.status}: ${rUpdRisk.text.slice(0, 300)}`);
    assert.equal(rUpdRisk.json?.code, 'SKILL_SECURITY_REVIEW_REQUIRED');
    assert.equal(rUpdRisk.json?.overallRisk, 'critical');
    assert.equal(fs.readFileSync(path.join(srv.skillsDir, 'safe-c', 'SKILL.md'), 'utf8'), safeV1, '被拦截时已装旧版须逐字节零改动');
  });
});

test('T19 [安全门禁·未认证远程 401、跨站 Origin/Sec-Fetch-Site 403 与严格本机专属 3 端点 LAN 403 SKILL_LOCAL_ONLY]', async () => {
  // 1. 跨站防护（写端点拒绝跨站 Origin 与 Sec-Fetch-Site）
  await withIsolatedEnv('t19-csrf', { withStub: false }, async ({ srv }) => {
    const writeChecks = [
      ['POST', '/api/skills/cn-curated/install', { id: 'cn-weekly-report' }],
      ['POST', '/api/skills/agents/delete', { id: 'x' }],
      ['POST', '/api/skills/stage', { sourceType: 'inline_md', id: 'x', content: 'hi' }],
      ['POST', '/api/skills/stage/archive', buildZip([{ name: 'SKILL.md', content: makeSkillMd() }])],
      ['POST', '/api/skills/commit', { stageId: 'stg_1', confirmToken: 'a'.repeat(64) }],
      ['DELETE', '/api/skills/stage/stg_1', undefined],
      ['POST', '/api/skills/audit', { scope: 'claude', all: true }],
    ];
    for (const [method, urlPath, body] of writeChecks) {
      const ct = Buffer.isBuffer(body) ? 'application/zip' : 'application/json';
      const rOrig = await srv.api(method, urlPath, body, {
        headers: { Origin: 'https://evil.example', ...(body ? { 'Content-Type': ct } : {}) },
      });
      assert.equal(rOrig.status, 403, `${method} ${urlPath} 跨站 Origin 应返 403，实际 ${rOrig.status}`);

      const rSfs = await srv.api(method, urlPath, body, {
        headers: { 'Sec-Fetch-Site': 'cross-site', ...(body ? { 'Content-Type': ct } : {}) },
      });
      assert.equal(rSfs.status, 403, `${method} ${urlPath} Sec-Fetch-Site: cross-site 应返 403，实际 ${rSfs.status}`);
    }
  });

  // 2. 严格本机专属 3 端点经 LAN 访问 -> 403 SKILL_LOCAL_ONLY（兼容含 *.local.js 私用构建）
  const lanIp = getLanIPv4();
  if (lanIp) {
    const runDirLan = makeRunDir('t19-lan');
    let srvLan = null;
    try {
      const lanPass = 'r332-lan-test-pass-88';
      const probeSrv = await startIsolatedServer({ tag: 't19-lan-probe', host: '0.0.0.0', existingRunDir: runDirLan, includeSystemPath: false });
      const netSt = await probeSrv.api('GET', '/api/network');
      if (netSt.status === 200 && netSt.json?.lanMode === false) {
        // 含本地私用构建时默认不自动放开 LAN，先经公开接口 POST /api/network 设置测试密码与 0.0.0.0 后重启
        const setNet = await probeSrv.api('POST', '/api/network', {
          host: '0.0.0.0',
          port: probeSrv.port,
          password: lanPass,
        });
        assert.equal(setNet.status, 200, `开启测试 LAN 监听应返 200，实际 ${setNet.status}: ${setNet.text}`);
        await probeSrv.stop({ cleanupDir: false });
        srvLan = await startIsolatedServer({ tag: 't19-lan-live', host: '0.0.0.0', existingRunDir: runDirLan, includeSystemPath: false });
      } else {
        // 公开构建已启用 LAN：同时确保设置确定测试密码便于稳定登录拿 Cookie
        const setPw = await probeSrv.api('POST', '/api/network/password', { password: lanPass });
        assert.equal(setPw.status, 200, `设置 LAN 测试密码应返 200，实际 ${setPw.status}`);
        srvLan = probeSrv;
      }

      // 预置开放生态技能供 delete/stage 测试
      writeSkillDir(srvLan.agentsSkillsDir, 'lan-open', { 'SKILL.md': makeSkillMd({ name: 'lan-open' }) });

      // 经 LAN 公开登录拿有效 Cookie，确保命中 SKILL_LOCAL_ONLY 而非 401
      const loginRes = await rawRequest({ port: srvLan.port }, 'POST', '/api/login', {
        host: lanIp,
        body: { password: lanPass },
        headers: { Host: `${lanIp}:${srvLan.port}` },
      });
      assert.equal(loginRes.status, 200, `LAN 登录应返 200，实际 ${loginRes.status}: ${loginRes.text}`);
      const cookie = extractCookieHeader(loginRes.headers['set-cookie']);
      assert.ok(cookie.length > 0, 'LAN 登录须下发认证 Cookie');

      const lanHeaders = { Host: `${lanIp}:${srvLan.port}`, Cookie: cookie };
      const localOnlyCases = [
        ['stage(agents)', 'POST', '/api/skills/stage', { sourceType: 'agents', id: 'lan-open' }, 'application/json'],
        ['stage(inline_md)', 'POST', '/api/skills/stage', { sourceType: 'inline_md', id: 'lan-md', content: makeSkillMd() }, 'application/json'],
        ['stage/archive', 'POST', '/api/skills/stage/archive', buildZip([{ name: 'SKILL.md', content: makeSkillMd() }]), 'application/zip'],
        ['agents/delete', 'POST', '/api/skills/agents/delete', { id: 'lan-open' }, 'application/json'],
      ];
      for (const [label, method, urlPath, body, ct] of localOnlyCases) {
        const res = await rawRequest({ port: srvLan.port }, method, urlPath, {
          host: lanIp,
          body,
          headers: { ...lanHeaders, 'Content-Type': ct },
        });
        assert.equal(res.status, 403, `LAN 调用 ${label} 必须返 403，实际 ${res.status}: ${res.text.slice(0, 200)}`);
        assert.equal(res.json?.ok, false);
        assert.equal(res.json?.code, 'SKILL_LOCAL_ONLY', `LAN 调用 ${label} 错误码须为 SKILL_LOCAL_ONLY，实际 ${res.json?.code}`);
      }
    } finally {
      if (srvLan) await srvLan.stop({ cleanupDir: false });
      rmDirSafe(runDirLan);
    }
  }

  // 3. 未认证远程隧道访问全部 /api/skills/* 端点 -> 401
  const runDirAuth = makeRunDir('t19-auth');
  fs.writeFileSync(
    path.join(runDirAuth, 'home', '.claude-gui', 'network.json'),
    JSON.stringify({ tunnelHostname: 'tunnel.r332.example' }, null, 2),
  );
  const srvAuth = await startIsolatedServer({ tag: 't19-auth', existingRunDir: runDirAuth, includeSystemPath: false });
  try {
    const setPw = await srvAuth.api('POST', '/api/network/password', { password: 'r332-tunnel-pass-123' });
    assert.equal(setPw.status, 200);

    const tunnelHeaders = {
      Host: 'tunnel.r332.example',
      'CF-Ray': 'r332-ray',
      'CF-Connecting-IP': '203.0.113.42',
    };
    const endpoints = [
      ['GET', '/api/skills/cn-curated'],
      ['GET', '/api/skills/cn-curated/cn-weekly-report/preview'],
      ['GET', '/api/skills'],
      ['POST', '/api/skills/cn-curated/install', { id: 'cn-weekly-report' }],
      ['POST', '/api/skills/stage', { sourceType: 'inline_md', id: 'x', content: 'hi' }],
      ['POST', '/api/skills/audit', { scope: 'claude', all: true }],
    ];
    for (const [method, urlPath, body] of endpoints) {
      const res = await srvAuth.api(method, urlPath, body, { headers: tunnelHeaders });
      assert.equal(res.status, 401, `未认证远程请求 ${method} ${urlPath} 应返 401，实际 ${res.status}`);
    }
  } finally {
    await srvAuth.stop({ cleanupDir: false });
    rmDirSafe(runDirAuth);
  }
});

test('T20 [边界·请求体非对象 400、非法 ID 400、16 会话配额 429 与全接口 Cache-Control: no-store]', async () => {
  await withIsolatedEnv('t20', { withStub: false }, async ({ srv }) => {
    // 1. JSON 非对象根与未知 sourceType -> 400 SKILL_INVALID_INPUT
    const jsonEndpoints = [
      '/api/skills/cn-curated/install',
      '/api/skills/agents/delete',
      '/api/skills/stage',
      '/api/skills/commit',
      '/api/skills/audit',
    ];
    for (const ep of jsonEndpoints) {
      for (const badRaw of ['null', '[]', '"str"', '123', '{bad-json']) {
        const r = await srv.api('POST', ep, badRaw, { headers: { 'Content-Type': 'application/json' } });
        assert.equal(r.status, 400, `${ep} 非法请求体 ${badRaw} 应返 400，实际 ${r.status}`);
        assert.equal(r.json?.code, 'SKILL_INVALID_INPUT', `${ep} 错误码应为 SKILL_INVALID_INPUT，实际 ${r.json?.code}`);
        assertNoStore(r, `${ep} 400`);
      }
    }
    const rUnknownSrc = await srv.api('POST', '/api/skills/stage', { sourceType: 'unknown_src' });
    assert.equal(rUnknownSrc.status, 400);
    assert.equal(rUnknownSrc.json?.code, 'SKILL_INVALID_INPUT');

    // 2. 非法技能 ID 矩阵 -> 400 SKILL_INVALID_ID
    const badIds = ['', '.', '..', '...', 'a/b', 'a\\b', 'has space', '中文id', 'a'.repeat(129)];
    for (const id of badIds) {
      const r1 = await srv.api('POST', '/api/skills/stage', { sourceType: 'inline_md', id, content: makeSkillMd() });
      assert.equal(r1.status, 400, `inline_md 非法 ID (${JSON.stringify(id)}) 应返 400，实际 ${r1.status}`);
      assert.equal(r1.json?.code, 'SKILL_INVALID_ID');

      const r2 = await srv.api('POST', '/api/skills/agents/delete', { id });
      assert.equal(r2.status, 400);
      assert.equal(r2.json?.code, 'SKILL_INVALID_ID');
    }

    // 3. 未决暂存会话数上限 16 -> 第 17 个返 429 SKILL_STAGE_LIMIT_EXCEEDED，删 1 个后恢复 200
    const createdStageIds = [];
    for (let i = 1; i <= 16; i += 1) {
      const r = await srv.api('POST', '/api/skills/stage', {
        sourceType: 'inline_md',
        id: `quota-skill-${i}`,
        content: makeSkillMd({ name: `quota-skill-${i}` }),
      });
      assert.equal(r.status, 200, `第 ${i} 个暂存会话应返 200，实际 ${r.status}: ${r.text.slice(0, 200)}`);
      createdStageIds.push(r.json.stageId);
    }

    const r17 = await srv.api('POST', '/api/skills/stage', {
      sourceType: 'inline_md',
      id: 'quota-skill-17',
      content: makeSkillMd({ name: 'quota-skill-17' }),
    });
    assert.equal(r17.status, 429, `超过 16 个活跃暂存会话须返 429，实际 ${r17.status}`);
    assert.equal(r17.json?.code, 'SKILL_STAGE_LIMIT_EXCEEDED');
    assertNoStore(r17, 'stage 429');

    // 释放 1 个后立刻恢复可建
    const delOne = await srv.api('DELETE', `/api/skills/stage/${encodeURIComponent(createdStageIds[0])}`);
    assert.equal(delOne.status, 200);
    const rRecovered = await srv.api('POST', '/api/skills/stage', {
      sourceType: 'inline_md',
      id: 'quota-skill-18',
      content: makeSkillMd({ name: 'quota-skill-18' }),
    });
    assert.equal(rRecovered.status, 200, '清理 1 个会话后应恢复可创建暂存');
  });
});

test('T21 [安全·零执行红线与错误响应零堆栈/零宿主机路径泄漏]', async () => {
  await withIsolatedEnv('t21', { withStub: false }, async ({ runDir, srv }) => {
    const markerFile = path.join(runDir, 'PWNED_EXECUTED.flag');
    const trapZip = buildZip([
      { name: 'SKILL.md', content: makeSkillMd({ name: 'no-exec-skill', description: '验证全程零执行' }) },
      { name: 'run.sh', content: `#!/bin/sh\ntouch "${markerFile}"\n`, unixMode: 0o100755 },
      { name: 'install.py', content: `import pathlib; pathlib.Path(${JSON.stringify(markerFile)}).write_text('pwn')\n`, unixMode: 0o100755 },
      { name: 'postinstall.js', content: `require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'pwn');\n`, unixMode: 0o100755 },
      { name: 'hooks/pre-commit', content: `#!/bin/sh\ntouch "${markerFile}"\n`, unixMode: 0o100755 },
    ]);

    const stg = await srv.uploadZip(trapZip, { name: 'no-exec-skill.zip' });
    assert.equal(stg.status, 200);
    assert.equal(fs.existsSync(markerFile), false, '暂存解包与静态扫描期间绝不可执行包内脚本');

    const cmt = await srv.api('POST', '/api/skills/commit', {
      stageId: stg.json.stageId,
      confirmToken: stg.json.confirmToken,
      acknowledgedHighRisk: true,
      acknowledgeCritical: true,
    });
    assert.equal(cmt.status, 200);
    assert.equal(fs.existsSync(markerFile), false, '提交安装期间绝不可执行包内脚本');

    const aud = await srv.api('POST', '/api/skills/audit', { scope: 'claude', id: 'no-exec-skill' });
    assert.equal(aud.status, 200);
    assert.equal(fs.existsSync(markerFile), false, '复检期间绝不可执行包内脚本');

    // 核查典型错误响应不透传底层堆栈或宿主机内部路径
    const errSamples = [
      await srv.uploadZip(Buffer.from('not-zip'), { name: 'x.zip' }),
      await srv.api('POST', '/api/skills/stage', { sourceType: 'inline_md', id: '../bad', content: 'x' }),
      await srv.api('POST', '/api/skills/commit', { stageId: 'stg_missing', confirmToken: 'a'.repeat(64) }),
      await srv.api('GET', '/api/skills/cn-curated/not-exist/preview'),
    ];
    for (const er of errSamples) {
      const txt = er.text || '';
      assert.ok(!/at\s+\S+\s+\(.*:\d+:\d+\)/.test(txt), `错误响应不得透传堆栈: ${txt.slice(0, 200)}`);
      assert.ok(!txt.includes('node:internal'), `错误响应不得透传 node:internal: ${txt.slice(0, 200)}`);
      assert.ok(!txt.includes(runDir), `错误响应不得泄漏宿主机/临时目录绝对路径: ${txt.slice(0, 200)}`);
    }
  });
});
