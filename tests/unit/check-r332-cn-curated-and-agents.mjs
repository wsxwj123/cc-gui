#!/usr/bin/env node
// r332 白盒单测 3：8 个内置精选技能 CRLF 归一化 sha256 与 5 维全 safe、专用镜像 HTTPS 校验/禁重定向/防覆盖、
// ~/.agents/skills/ 顶层软链 422、深层软链 preFindings 透传与 Windows Junction 非递归 rmdir 回退 unlink。
// Run: node tests/unit/check-r332-cn-curated-and-agents.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const REAL_HOME = process.env.HOME;
const REAL_PROFILE = process.env.USERPROFILE;
const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'cgui-r332-unit-cur-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

const {
  CN_CURATED_ASSETS_DIR,
  fetchMirrorCuratedItems,
  getCnCuratedCatalog,
  loadBundledCatalog,
  normalizeLfSha256,
  validateCuratedMirrorUrl,
  validateMirrorItems,
} = await import('../../server/services/cn-curated-skills.js');
const { scanSkillDirectory } = await import('../../server/utils/skill-security-scanner.js');
const {
  SkillServiceError,
  deleteAgentsSkill,
  getSkillsDir,
  stageFromAgentsDir,
  withSkillsWriteLock,
} = await import('../../server/services/skill-staging.js');

let passed = 0;
let failure = null;
const run = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

console.log('check-r332-cn-curated-and-agents');

try {
  await run('1. 全部 8 个内置精选中文技能 LF/CRLF 归一化 sha256 验真且 5 维扫描全 safe (0 findings)', async () => {
    const catalog = loadBundledCatalog();
    assert.ok(catalog.skills.length >= 8);
    for (const sk of catalog.skills) {
      const dir = path.join(CN_CURATED_ASSETS_DIR, sk.id);
      const raw = await fs.readFile(path.join(dir, 'SKILL.md'), 'utf8');
      assert.equal(normalizeLfSha256(raw), sk.sha256, `${sk.id} LF sha256 不匹配`);
      assert.equal(normalizeLfSha256(raw.replace(/\n/g, '\r\n')), sk.sha256, `${sk.id} CRLF 归一化 sha256 须一致`);
      const scan = await scanSkillDirectory(dir);
      assert.equal(scan.hardBlocked, false);
      assert.equal(scan.report.overallRisk, 'safe', `${sk.id} 应全 safe，实际: ${JSON.stringify(scan.report.findings)}`);
      assert.equal(scan.report.totalFindingsCount, 0);
    }
  });

  await run('2. 专用 HTTPS 镜像校验器拒绝非 HTTPS/内嵌凭据/私网 IP，禁重定向且拒绝覆盖内置同名（含大小写）', async () => {
    const fakePublicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const fakePrivateLookup = async () => [{ address: '10.0.0.1', family: 4 }];

    assert.equal((await validateCuratedMirrorUrl('http://mirror.example/index.json', { lookup: fakePublicLookup })).ok, false);
    assert.equal((await validateCuratedMirrorUrl('https://u:p@mirror.example/index.json', { lookup: fakePublicLookup })).ok, false);
    assert.equal((await validateCuratedMirrorUrl('https://127.0.0.1/index.json', { lookup: fakePublicLookup })).ok, false);
    assert.equal((await validateCuratedMirrorUrl('https://internal.example/index.json', { lookup: fakePrivateLookup })).ok, false);
    assert.equal((await validateCuratedMirrorUrl('https://mirror.example/index.json', { lookup: fakePublicLookup })).ok, true);

    // 重定向 302 必须失败回退
    const redirRes = await fetchMirrorCuratedItems('https://mirror.example/index.json', new Set(['cn-weekly-report']), {
      lookup: fakePublicLookup,
      fetchImpl: async () => ({ status: 302, ok: false, headers: new Headers({ location: 'https://other.example/x.json' }), body: null }),
    });
    assert.equal(redirRes.ok, false);

    // 防覆盖内置同名（含大小写碰撞）与批内去重
    const validExtra = {
      id: 'cn-extra-one',
      title: '额外精选',
      summary: '简述',
      description: '详细说明',
      category: 'dev',
      tags: ['研发'],
      installSource: { type: 'repo', host: 'gitee', repo: 'org/repo', skillId: 'cn-extra-one' },
    };
    const items = validateMirrorItems([
      { ...validExtra, id: 'CN-WEEKLY-REPORT' }, // 碰撞内置，必须丢弃
      validExtra,
      { ...validExtra, id: 'CN-EXTRA-ONE' }, // 批内大小写重复，必须丢弃
      { ...validExtra, id: 'bad-cat', category: 'unknown' }, // 非法分类，丢弃
    ], new Set(['cn-weekly-report']));
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 'cn-extra-one');
    assert.equal(items[0].bundled, false);
    assert.equal(items[0].auditStatus, 'requires_scan');
  });

  await run('3. ~/.agents/skills/ 顶层软链硬拒 422 与深层软链 preFindings 透传 hardBlocked:true', async () => {
    const agentsDir = path.join(tmpHome, '.agents', 'skills');
    const extDir = path.join(tmpHome, 'ext-secret');
    await fs.mkdir(agentsDir, { recursive: true });
    await fs.mkdir(extDir, { recursive: true });
    await fs.writeFile(path.join(extDir, 'data.txt'), 'secret');

    await fs.symlink(extDir, path.join(agentsDir, 'top-link'));
    await assert.rejects(
      () => stageFromAgentsDir('top-link'),
      (e) => e instanceof SkillServiceError && e.status === 422 && e.code === 'SKILL_SYMLINK_ESCAPE',
    );

    const deepDir = path.join(agentsDir, 'deep-link-skill');
    await fs.mkdir(path.join(deepDir, 'sub'), { recursive: true });
    await fs.writeFile(path.join(deepDir, 'SKILL.md'), '---\nname: deep-link-skill\n---\n正常说明\n');
    await fs.symlink(path.join(extDir, 'data.txt'), path.join(deepDir, 'sub', 'leak.txt'));

    const stg = await stageFromAgentsDir('deep-link-skill');
    assert.equal(stg.items[0].hardBlocked, true);
    assert.equal(stg.items[0].canCommit, false);
    assert.ok(stg.items[0].report.findings.some((f) => f.ruleId === 'struct-symlink-escape'));
  });

  await run('4. Windows Junction / 软链卸载走非递归 rmdir，仅在 ENOTDIR/EINVAL 回退 unlink', async () => {
    const calls = [];
    // 分支 A: Windows 目录 Junction -> rmdir 直接成功，不调 unlink / rm
    const fakeJunctionFs = {
      lstat: async () => ({ isSymbolicLink: () => true }),
      rmdir: async (p) => { calls.push(['rmdir', p]); },
      unlink: async (p) => { calls.push(['unlink', p]); },
      rm: async (p) => { calls.push(['rm', p]); },
    };
    const r1 = await deleteAgentsSkill('win-junction', {
      platform: 'win32',
      fspImpl: fakeJunctionFs,
      agentsDir: 'C:\\Users\\demo\\.agents\\skills',
    });
    assert.equal(r1.unlinkedSymlink, true);
    assert.deepEqual(calls.map((c) => c[0]), ['rmdir']);

    // 分支 B: Windows 文件符号链接 -> rmdir 抛 ENOTDIR -> 精确回退 unlink
    calls.length = 0;
    const fakeFileLinkFs = {
      lstat: async () => ({ isSymbolicLink: () => true }),
      rmdir: async () => { calls.push(['rmdir']); const e = new Error('not dir'); e.code = 'ENOTDIR'; throw e; },
      unlink: async () => { calls.push(['unlink']); },
    };
    const r2 = await deleteAgentsSkill('win-file-link', {
      platform: 'win32',
      fspImpl: fakeFileLinkFs,
      agentsDir: 'C:\\Users\\demo\\.agents\\skills',
    });
    assert.equal(r2.unlinkedSymlink, true);
    assert.deepEqual(calls.map((c) => c[0]), ['rmdir', 'unlink']);

    // 分支 C: Windows rmdir 抛 EPERM -> 原样上抛，绝不静默误删
    const fakePermErrFs = {
      lstat: async () => ({ isSymbolicLink: () => true }),
      rmdir: async () => { const e = new Error('perm'); e.code = 'EPERM'; throw e; },
      unlink: async () => { throw new Error('不应回退 unlink'); },
    };
    await assert.rejects(
      () => deleteAgentsSkill('win-eperm', { platform: 'win32', fspImpl: fakePermErrFs, agentsDir: 'C:\\Users\\demo\\.agents\\skills' }),
      (e) => e.code === 'EPERM',
    );
  });

  await run('5. [R2-重要6/11/建议] 镜像禁非 443 端口与 repo/branch 穿越、大小写安装态识别与 deleteAgentsSkill 锁内 lstat', async () => {
    const fakePublicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    assert.equal((await validateCuratedMirrorUrl('https://mirror.example:8443/index.json', { lookup: fakePublicLookup })).ok, false);
    assert.equal((await validateCuratedMirrorUrl('https://metadata.goog/index.json', { lookup: fakePublicLookup })).ok, false);
    assert.equal((await validateCuratedMirrorUrl('https://nas.lan/index.json', { lookup: fakePublicLookup })).ok, false);
    assert.equal((await validateCuratedMirrorUrl('https://router.home.arpa/index.json', { lookup: fakePublicLookup })).ok, false);

    const baseItem = {
      id: 'cn-extra-safe',
      title: '额外精选',
      summary: '简述',
      description: '详细说明',
      category: 'dev',
      tags: ['研发'],
      installSource: { type: 'repo', host: 'gitee', repo: 'org/repo', skillId: 'cn-extra-safe' },
    };
    const badMirrorItems = [
      { ...baseItem, id: 'bad-repo-1', installSource: { ...baseItem.installSource, repo: 'org/..' } },
      { ...baseItem, id: 'bad-repo-2', installSource: { ...baseItem.installSource, repo: '../evil' } },
      { ...baseItem, id: 'bad-br-1', installSource: { ...baseItem.installSource, branch: '../main' } },
      { ...baseItem, id: 'bad-br-2', installSource: { ...baseItem.installSource, branch: 'a//b' } },
      { ...baseItem, id: 'bad-br-3', installSource: { ...baseItem.installSource, branch: '/main' } },
    ];
    assert.deepEqual(validateMirrorItems(badMirrorItems, new Set()), []);

    // 大小写碰撞安装态识别：磁盘安装 CN-WEEKLY-REPORT 时，目录返回 cn-weekly-report.installed === true
    const upperDir = path.join(getSkillsDir(), 'CN-WEEKLY-REPORT');
    await fs.mkdir(upperDir, { recursive: true });
    await fs.writeFile(path.join(upperDir, 'SKILL.md'), '---\nname: cn-weekly-report\nversion: 1.0.0\n---\nhi\n');
    const cat = await getCnCuratedCatalog({ refresh: false });
    const wk = cat.skills.find((s) => s.id === 'cn-weekly-report');
    assert.equal(wk?.installed, true, '大小写差异的已安装目录须识别为 installed: true');
    await fs.rm(upperDir, { recursive: true, force: true });

    // 验证 deleteAgentsSkill 的 lstat 位于 withSkillsWriteLock 临界区内（在锁持有期间不会抢先执行）
    const events = [];
    let releaseLock;
    const hold = withSkillsWriteLock(() => new Promise((r) => {
      events.push('lock-acquired');
      releaseLock = () => { events.push('lock-releasing'); r(); };
    }));
    await new Promise((r) => setTimeout(r, 10));
    const delPromise = deleteAgentsSkill('toctou-skill', {
      agentsDir: path.join(tmpHome, '.agents', 'skills'),
      fspImpl: {
        lstat: async () => {
          events.push('lstat');
          const e = new Error('not found');
          e.code = 'ENOENT';
          throw e;
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(events, ['lock-acquired'], '写锁释放前 lstat 不得提前执行');
    releaseLock();
    await hold;
    await assert.rejects(() => delPromise, (e) => e instanceof SkillServiceError && e.code === 'SKILL_NOT_FOUND');
    assert.deepEqual(events, ['lock-acquired', 'lock-releasing', 'lstat']);
  });
} catch (err) {
  failure = err;
} finally {
  await fs.rm(tmpHome, { recursive: true, force: true }).catch(() => {});
  if (REAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = REAL_HOME;
  if (REAL_PROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = REAL_PROFILE;
}

if (failure) throw failure;
console.log(`check-r332-cn-curated-and-agents: ${passed} 项全通过`);
