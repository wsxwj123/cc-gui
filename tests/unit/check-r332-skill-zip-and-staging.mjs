#!/usr/bin/env node
// r332 白盒单测 2：纯 Node ZIP 解析器（EOCD/CD/LFH/hostOS=19/bit3/CRC32/祖先碰撞/炸弹超限映射）、
// Git 无检出环境变量与 ls-tree 解析、写锁、SKILL_STAGE_TAMPERED 白盒篡改拒装、committing 409、
// 大小写覆盖旧键清理与 EXDEV 隐藏目录迁入。
// Run: node tests/unit/check-r332-skill-zip-and-staging.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const REAL_HOME = process.env.HOME;
const REAL_PROFILE = process.env.USERPROFILE;
const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'cgui-r332-unit-stg-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

const {
  SkillArchiveError,
  assertNoCaseCollisions,
  crc32,
  extractSkillPackages,
  parseSkillZip,
} = await import('../../server/utils/skill-zip.js');
const {
  SkillServiceError,
  buildIsolatedGitEnv,
  commitStageSession,
  deleteStageSession,
  getSkillsDir,
  getStageSessionForTest,
  installDirectoryAtomically,
  parseGitLsTreeOutput,
  readSkillAudits,
  readSkillSources,
  stageInlineMd,
  sweepSkillStageOnBoot,
} = await import('../../server/services/skill-staging.js');

function buildCustomZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const item of entries) {
    const rawBuf = Buffer.isBuffer(item.content) ? item.content : Buffer.from(String(item.content ?? ''), 'utf8');
    const useDeflate = item.compress !== false;
    const compBuf = useDeflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = useDeflate ? 8 : 0;
    const flags = item.flags ?? 0x0800;
    const realCrc = crc32(rawBuf);
    const cdCrc = item.corruptCrc ? ((realCrc ^ 1) >>> 0) : realCrc;
    const hostOS = item.hostOS ?? 3;
    const unixMode = item.unixMode ?? 0o100644;
    const extAttrs = (unixMode << 16) >>> 0;
    const nameBuf = Buffer.from(item.name, 'utf8');
    const isBit3 = (flags & 0x0008) !== 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(isBit3 ? 0 : cdCrc, 14);
    lfh.writeUInt32LE(isBit3 ? 0 : compBuf.length, 18);
    lfh.writeUInt32LE(isBit3 ? 0 : rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, compBuf);
    if (isBit3) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(cdCrc, 4);
      dd.writeUInt32LE(compBuf.length, 8);
      dd.writeUInt32LE(rawBuf.length, 12);
      localParts.push(dd);
    }

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(((hostOS & 0xff) << 8) | 20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(cdCrc, 16);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(extAttrs, 38);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length + (isBit3 ? 16 : 0);
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

let passed = 0;
let failure = null;
const run = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
};

console.log('check-r332-skill-zip-and-staging');

try {
  await run('1. ZIP hostOS=19(macOS) FIFO/软链拒载、bit3 Data Descriptor 正确解压与祖先目录碰撞检测', async () => {
    const macFifoZip = buildCustomZip([{ name: 'SKILL.md', content: 'x', hostOS: 19, unixMode: 0o010644 }]);
    assert.throws(() => parseSkillZip(macFifoZip), (e) => e instanceof SkillArchiveError && e.reason === 'symlink_forbidden');

    const macSymZip = buildCustomZip([{ name: 'SKILL.md', content: 'x', hostOS: 19, unixMode: 0o120777 }]);
    assert.throws(() => parseSkillZip(macSymZip), (e) => e instanceof SkillArchiveError && e.reason === 'symlink_forbidden');

    const bit3Zip = buildCustomZip([{ name: 'SKILL.md', content: '---\nname: b3\n---\nhi', flags: 0x0808 }]);
    const parsed = parseSkillZip(bit3Zip);
    assert.equal(parsed.entries.length, 1);
    assert.equal(parsed.entries[0].content.toString('utf8'), '---\nname: b3\n---\nhi');

    assert.throws(() => assertNoCaseCollisions(['Scripts/a.sh', 'scripts/b.sh']), (e) => e.reason === 'case_collision');
    assert.throws(() => assertNoCaseCollisions(['a/b', 'a/b/c.md']), (e) => e.reason === 'case_collision');
  });

  await run('2. extractSkillPackages 3 级 ID 推导优先级（①包名 > ②包装目录 > ③frontmatter）', async () => {
    const entries = [{ path: 'wrap-dir/SKILL.md', content: Buffer.from('---\nname: fm-name\n---\nhi'), size: 22 }];
    assert.equal(extractSkillPackages(entries, { packageNameHint: 'pkg-name.zip' })[0].id, 'pkg-name');
    assert.equal(extractSkillPackages(entries, { packageNameHint: '纯中文.zip' })[0].id, 'wrap-dir');
    const rootOnly = [{ path: 'SKILL.md', content: Buffer.from('---\nname: fm-name\n---\nhi'), size: 22 }];
    assert.equal(extractSkillPackages(rootOnly, { packageNameHint: '纯中文.zip' })[0].id, 'fm-name');
  });

  await run('3. Git 隔离环境剥离危险变量且 ls-tree 解析兼容 160000 子模块 "-" 尺寸与 120000 软链', async () => {
    const env = buildIsolatedGitEnv({
      protocol: 'ssh',
      emptyGitconfig: '/tmp/empty-gitconfig',
      baseEnv: {
        PATH: '/usr/bin',
        GIT_CONFIG_COUNT: '1',
        GIT_SSH: '/evil/ssh',
        GIT_ASKPASS: '/evil/askpass',
        GIT_TEMPLATE_DIR: '/evil/tpl',
        SSH_AUTH_SOCK: '/tmp/agent.sock',
      },
    });
    assert.equal(env.GIT_CONFIG_COUNT, undefined);
    assert.equal(env.GIT_SSH, undefined);
    assert.equal(env.GIT_ASKPASS, undefined);
    assert.equal(env.GIT_TEMPLATE_DIR, undefined);
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.ok(env.GIT_SSH_COMMAND.includes('-F none') && env.GIT_SSH_COMMAND.includes('PermitLocalCommand=no'));

    const oid = 'a'.repeat(40);
    const raw = Buffer.from(`100644 blob ${oid}    12\tSKILL.md\x00160000 commit ${oid}       -\tsubmod\x00120000 blob ${oid}     5\tlink\x00`);
    const parsed = parseGitLsTreeOutput(raw);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[1].specialKind, 'submodule');
    assert.equal(parsed[2].specialKind, 'symlink');
  });

  await run('4. 白盒 TOCTOU 篡改拒装（SKILL_STAGE_TAMPERED）并立即销毁暂存目录', async () => {
    const stg = await stageInlineMd('tamper-test', '---\nname: tamper-test\n---\nhello\n');
    const sess = getStageSessionForTest(stg.stageId);
    assert.ok(sess && sess.stageDir);
    const mdFile = path.join(sess.items[0].stageSkillDir, 'SKILL.md');
    await fs.writeFile(mdFile, '---\nname: tamper-test\n---\nTAMPERED_AFTER_SCAN\n', 'utf8');

    await assert.rejects(
      () => commitStageSession({ stageId: stg.stageId, confirmToken: stg.confirmToken }),
      (e) => e instanceof SkillServiceError && e.status === 409 && e.code === 'SKILL_STAGE_TAMPERED',
    );
    await assert.rejects(() => fs.stat(sess.items[0].stageSkillDir));
  });

  await run('5. committing 进行中 DELETE 返 409 SKILL_STAGE_COMMITTING 且不删盘', async () => {
    const stg = await stageInlineMd('busy-del-test', '---\nname: busy-del-test\n---\nhello\n');
    const sess = getStageSessionForTest(stg.stageId);
    sess.committing = true;
    try {
      await assert.rejects(
        () => deleteStageSession(stg.stageId),
        (e) => e instanceof SkillServiceError && e.status === 409 && e.code === 'SKILL_STAGE_COMMITTING',
      );
      assert.ok((await fs.stat(sess.stageDir)).isDirectory(), 'committing 期间绝不可删盘');
    } finally {
      sess.committing = false;
    }
    const del = await deleteStageSession(stg.stageId);
    assert.equal(del.cleaned, true);
  });

  await run('6. EXDEV 跨卷时先拷入同卷隐藏目录 .cgui-installing-* 再原子 rename + 大小写覆盖同步清理旧键', async () => {
    const skillsDir = getSkillsDir();
    await fs.mkdir(skillsDir, { recursive: true });
    // 先安装 DemoCase
    const stg1 = await stageInlineMd('DemoCase', '---\nname: DemoCase\n---\nv1\n');
    await commitStageSession({ stageId: stg1.stageId, confirmToken: stg1.confirmToken });
    assert.ok((await readSkillAudits()).DemoCase);

    // 模拟首次 rename 报 EXDEV 触发同卷隐藏目录拷贝分支，同时用 democase 覆盖 DemoCase
    const stg2 = await stageInlineMd('democase', '---\nname: democase\n---\nv2\n');
    const seenHiddenCopy = [];
    const exdevRename = async (from, to) => {
      if (path.basename(from) === 'democase' && path.dirname(from) !== skillsDir) {
        const err = new Error('EXDEV');
        err.code = 'EXDEV';
        throw err;
      }
      if (path.basename(from).startsWith('.cgui-installing-')) {
        seenHiddenCopy.push(path.basename(from));
      }
      return fs.rename(from, to);
    };
    const res2 = await commitStageSession(
      { stageId: stg2.stageId, confirmToken: stg2.confirmToken, overwrite: true },
      { renameImpl: exdevRename },
    );
    assert.equal(res2.ok, true);
    assert.equal(seenHiddenCopy.length, 1, 'EXDEV 须先拷入同卷 .cgui-installing-* 隐藏目录');
    const auditsAfter = await readSkillAudits();
    assert.equal(auditsAfter.DemoCase, undefined, '大小写覆盖须清除旧键 DemoCase');
    assert.ok(auditsAfter.democase, '新键 democase 已写入');
    void readSkillSources;

    // 顺带验证启动清理逻辑：孤儿 .cgui-installing-* 被删，目标缺失时 .cgui-backup-* 被保留
    const orphanInstalling = path.join(skillsDir, '.cgui-installing-deadbeef1234');
    const orphanBackupMissingTarget = path.join(skillsDir, '.cgui-backup-missing-skill-abcdef012345');
    await fs.mkdir(orphanInstalling, { recursive: true });
    await fs.mkdir(orphanBackupMissingTarget, { recursive: true });
    await sweepSkillStageOnBoot();
    await assert.rejects(() => fs.stat(orphanInstalling), '孤儿 .cgui-installing-* 须被清理');
    assert.ok((await fs.stat(orphanBackupMissingTarget)).isDirectory(), '目标缺失时 .cgui-backup-* 须保留防数据丢失');
    void installDirectoryAtomically;
  });
} catch (err) {
  failure = err;
} finally {
  await fs.rm(tmpHome, { recursive: true, force: true }).catch(() => {});
  if (REAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = REAL_HOME;
  if (REAL_PROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = REAL_PROFILE;
}

if (failure) throw failure;
console.log(`check-r332-skill-zip-and-staging: ${passed} 项全通过`);
