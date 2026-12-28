#!/usr/bin/env node
// r332 白盒单测 2：纯 Node ZIP 解析器（EOCD/CD/LFH/hostOS=19/bit3/CRC32/祖先碰撞/炸弹超限映射）、
// Git 无检出环境变量与 ls-tree 解析、写锁、SKILL_STAGE_TAMPERED 白盒篡改拒装、committing 409、
// 大小写覆盖旧键清理与 EXDEV 隐藏目录迁入。
// Run: node tests/unit/check-r332-skill-zip-and-staging.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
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
  isValidSkillId,
  parseSkillZip,
} = await import('../../server/utils/skill-zip.js');
const {
  SkillServiceError,
  buildIsolatedGitEnv,
  commitStageSession,
  createSkillPinnedDispatcher,
  deleteStageSession,
  getSkillsDir,
  getStageSessionForTest,
  installDirectoryAtomically,
  parseGitLsTreeOutput,
  readSkillAudits,
  readSkillSources,
  sanitizePublicErrorMessage,
  stageFromGitUrl,
  stageInlineMd,
  sweepSkillStageOnBoot,
} = await import('../../server/services/skill-staging.js');
const {
  default: skillsRouter,
  hostOf,
  isSafeBranchName,
  isSafeRepoSlug,
  isSafeSkillRoot,
  locateSkills,
  parseStrictIds,
  skillsBodyErrorHandler,
} = await import('../../server/routes/skills.js');
const { default: express } = await import('express');
const { proxyGet } = await import('../../server/utils/github-fetch.js');
const { sanitizePluginErrorText } = await import('../../server/utils/plugin-git-url.js');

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
    cdh.writeUInt16LE(item.cdFlags ?? flags, 8);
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
    const skillDirBefore = sess.items[0].stageSkillDir;
    const mdFile = path.join(skillDirBefore, 'SKILL.md');
    await fs.writeFile(mdFile, '---\nname: tamper-test\n---\nTAMPERED_AFTER_SCAN\n', 'utf8');

    await assert.rejects(
      () => commitStageSession({ stageId: stg.stageId, confirmToken: stg.confirmToken }),
      (e) => e instanceof SkillServiceError && e.status === 409 && e.code === 'SKILL_STAGE_TAMPERED',
    );
    assert.deepEqual(sess.items, [], 'TAMPERED_DESTROYED 终态须清空 items 释放内存');
    await assert.rejects(() => fs.stat(skillDirBefore));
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

  await run('7. [R2-重要4/10] 严格技能 ID（禁原型键/Windows 保留名/尾随点）与 ZIP 单边 bit3/全局压缩比/CON .txt 拒载', async () => {
    for (const badId of ['__proto__', 'prototype', 'constructor', 'CON', 'PRN', 'AUX', 'NUL', 'COM0', 'LPT0', 'CONIN$', 'CONOUT$', 'my-skill.', 'my-skill ', 'con.txt']) {
      assert.equal(isValidSkillId(badId), false, `非法技能 ID 须被拒绝: ${JSON.stringify(badId)}`);
    }
    assert.equal(isValidSkillId('valid-skill_01.v2'), true);

    // Windows 带空格保留设备名 CON .txt
    const conSpaceZip = buildCustomZip([
      { name: 'SKILL.md', content: '---\nname: ok\n---\nhi' },
      { name: 'CON .txt', content: 'x' },
    ]);
    assert.throws(() => parseSkillZip(conSpaceZip), (e) => e instanceof SkillArchiveError && e.status === 422 && e.reason === 'invalid_filename');

    // 单边 bit 3 置位（CD 置 0x0808 而 LFH 仅 0x0800）-> 400 SKILL_ARCHIVE_INVALID
    const oneSidedBit3 = buildCustomZip([
      { name: 'SKILL.md', content: '---\nname: ok\n---\nhi', flags: 0x0800, cdFlags: 0x0808 },
    ]);
    assert.throws(() => parseSkillZip(oneSidedBit3), (e) => e instanceof SkillArchiveError && e.status === 400 && e.code === 'SKILL_ARCHIVE_INVALID');

    // 整包全局压缩比拦截（20 × 950 KiB 全零文件，单文件 < 2 MiB 但总解压 ~19 MiB 且全包压缩比 > 100x）
    const zeroChunk = Buffer.alloc(950 * 1024, 0);
    const bombEntries = [{ name: 'SKILL.md', content: '---\nname: bomb\n---\nhi' }];
    for (let i = 0; i < 20; i += 1) {
      bombEntries.push({ name: `pad-${i}.txt`, content: zeroChunk });
    }
    const globalBombZip = buildCustomZip(bombEntries);
    assert.throws(() => parseSkillZip(globalBombZip), (e) => e instanceof SkillArchiveError && e.status === 422 && e.reason === 'zip_bomb');
  });

  await run('8. [R2-重要8/12/建议] 多字节 Token 稳定返 403、重命名撞上无关技能拒覆盖、ls-tree 5000 条上限与终态清空', async () => {
    const stg = await stageInlineMd('tok-check', '---\nname: tok-check\n---\nhi\n');
    // 64 个中文字符（UTF-8 192 字节）绝不得触发 timingSafeEqual RangeError 500
    await assert.rejects(
      () => commitStageSession({ stageId: stg.stageId, confirmToken: '你'.repeat(64) }),
      (e) => e instanceof SkillServiceError && e.status === 403 && e.code === 'SKILL_INVALID_CONFIRM_TOKEN',
    );
    await deleteStageSession(stg.stageId);

    // 重命名撞上本机无关已有技能：即使 overwrite: true 也必须返 409 且不覆盖无关技能
    const stgBase = await stageInlineMd('existing-unrelated', '---\nname: existing-unrelated\n---\nDO_NOT_TOUCH\n');
    await commitStageSession({ stageId: stgBase.stageId, confirmToken: stgBase.confirmToken });
    const stgIncoming = await stageInlineMd('incoming-skill', '---\nname: incoming-skill\n---\nINCOMING_CONTENT\n');
    await assert.rejects(
      () => commitStageSession({
        stageId: stgIncoming.stageId,
        confirmToken: stgIncoming.confirmToken,
        overwrite: true,
        renameMap: { 'incoming-skill': 'existing-unrelated' },
      }),
      (e) => e instanceof SkillServiceError && e.status === 409 && e.code === 'SKILL_NAME_CONFLICT',
    );
    const untouched = await fs.readFile(path.join(getSkillsDir(), 'existing-unrelated', 'SKILL.md'), 'utf8');
    assert.ok(untouched.includes('DO_NOT_TOUCH'), '重命名撞名时绝不得覆盖本机无关技能');

    // 正常提交后终态 session.items 清空释放内存
    const sess = getStageSessionForTest(stgIncoming.stageId);
    await commitStageSession({ stageId: stgIncoming.stageId, confirmToken: stgIncoming.confirmToken });
    assert.equal(sess.status, 'CONSUMED');
    assert.deepEqual(sess.items, []);

    // ls-tree 超过 5000 条目硬拒 entries_exceeded
    const oid = 'b'.repeat(40);
    const manyLines = Array.from({ length: 5005 }, (_, i) => `100644 blob ${oid}    1\tf${i}.txt`).join('\x00') + '\x00';
    assert.throws(
      () => parseGitLsTreeOutput(Buffer.from(manyLines)),
      (e) => e instanceof SkillArchiveError && e.status === 422 && e.reason === 'entries_exceeded',
    );
  });

  await run('9. [R2-重要5/6/9/11] repo/branch 防穿越、ids 严校验、非 443 端口拒绝、路径脱敏与畸形 JSON 401/403', async () => {
    for (const badRepo of ['owner/..', '../repo', './repo', 'a..b/c', 'onlyone', 'a/b/c']) {
      assert.equal(isSafeRepoSlug(badRepo), false, `非法 repo 须被拒: ${badRepo}`);
    }
    assert.equal(isSafeRepoSlug('anthropics/skills'), true);

    for (const badBranch of ['../main', 'a//b', '/main', 'main/', 'a/./b', 'a/..']) {
      assert.equal(isSafeBranchName(badBranch), false, `非法 branch 须被拒: ${badBranch}`);
    }
    assert.equal(isSafeBranchName('release/v1.2'), true);

    assert.throws(
      () => parseStrictIds(['good-id', '../evil'], { required: true }),
      (e) => e instanceof SkillServiceError && e.status === 400 && e.code === 'SKILL_INVALID_ID',
    );
    assert.deepEqual(parseStrictIds(['a', 'b', 'a'], { required: true }), ['a', 'b']);

    await assert.rejects(
      () => stageFromGitUrl('https://github.com:8443/owner/repo.git', null, {
        lookup: async () => [{ address: '140.82.114.4', family: 4 }],
      }),
      (e) => e instanceof SkillServiceError && e.status === 400 && e.code === 'SKILL_INVALID_GIT_URL',
    );

    const leaked = sanitizePublicErrorMessage('ENOENT: open /Users/alice/secret/file.txt and C:\\Users\\bob\\key.pem');
    assert.ok(!leaked.includes('/Users/alice') && !leaked.includes('C:\\Users\\bob'), `路径未脱敏: ${leaked}`);

    // 畸形 JSON 对未认证远程返回 401（绝不漏给底部全局处理器返 400），对本机专属端点远程已认证返回 403 SKILL_LOCAL_ONLY
    const makeRes = () => {
      const state = { status: null, body: null, headers: {}, headersSent: false };
      return {
        state,
        setHeader(k, v) { state.headers[k.toLowerCase()] = v; },
        status(code) { state.status = code; return this; },
        json(obj) { state.body = obj; state.headersSent = true; return this; },
      };
    };
    const parseErr = Object.assign(new SyntaxError('bad json'), { type: 'entity.parse.failed', status: 400 });

    // 模拟远程非回环请求（在临时 HOME 无密码时先用带伪装远程地址且已启密码或直接验证本机专属 403）：
    // 先验证未带认证且为非回环请求但未设密码时 isAuthorized 为 true -> 命中 SKILL_LOCAL_ONLY 403
    const remoteReq = {
      method: 'POST',
      originalUrl: '/api/skills/agents/delete',
      headers: { host: '192.168.1.10:6677' },
      socket: { remoteAddress: '192.168.1.25' },
    };
    const res403 = makeRes();
    skillsBodyErrorHandler(parseErr, remoteReq, res403, () => { throw new Error('不应调用 next'); });
    assert.equal(res403.state.status, 403);
    assert.equal(res403.state.body?.code, 'SKILL_LOCAL_ONLY');
    assert.equal(res403.state.headers['cache-control'], 'no-store');

    // 写入网络密码配置后，同一远程请求未带 Cookie -> 必须先返回 401
    await fs.mkdir(path.join(tmpHome, '.claude-gui'), { recursive: true });
    await fs.writeFile(
      path.join(tmpHome, '.claude-gui', 'network.json'),
      JSON.stringify({ passwordHash: 'scrypt:deadbeef:0123456789abcdef', tokenSecret: 'secret' }),
    );
    const { invalidateAuthCache } = await import('../../server/services/auth.js');
    invalidateAuthCache?.();
    const res401 = makeRes();
    skillsBodyErrorHandler(parseErr, remoteReq, res401, () => { throw new Error('不应调用 next'); });
    assert.equal(res401.state.status, 401);
    assert.equal(res401.state.headers['cache-control'], 'no-store');
  });

  await run('10. [R3-重要1/3/4+建议] 禁前导点/下划线 ID、引号含空格/正斜杠路径脱敏、HOSTS 原型安全、批内大小写判重与 Pinned 二次 IP 校验', async () => {
    for (const hiddenId of ['.hidden', '.cgui-installing-123', '_internal', '-leading-dash']) {
      assert.equal(isValidSkillId(hiddenId), false, `隐身/前导符号 ID 须被拒: ${hiddenId}`);
    }

    // 正斜杠 Windows 路径 + 引号内含空格 POSIX/Windows 绝对路径整段脱敏 + 超长输入耗时 < 50ms
    const sWinSlash = sanitizePublicErrorMessage('failed at C:/Users/alice/secret/app.js');
    assert.ok(!sWinSlash.includes('C:/Users/alice'), `正斜杠 Windows 路径未脱敏: ${sWinSlash}`);
    const sQuotedPosix = sanitizePublicErrorMessage("open '/Users/alice/claude gui/secret file.txt' failed");
    assert.ok(!sQuotedPosix.includes('claude gui') && !sQuotedPosix.includes('/Users/alice'), `引号含空格 POSIX 路径未脱敏: ${sQuotedPosix}`);
    const sQuotedWin = sanitizePublicErrorMessage('open "C:/Users/alice/my dir/secret.key" failed');
    assert.ok(!sQuotedWin.includes('my dir') && !sQuotedWin.includes('C:/Users'), `引号含空格 Windows 路径未脱敏: ${sQuotedWin}`);
    const t0 = performance.now();
    sanitizePublicErrorMessage('/Users/x/'.repeat(30_000));
    assert.ok(performance.now() - t0 < 50);

    // HOSTS 原型键安全
    assert.equal(hostOf('toString').domain, 'github.com');
    assert.equal(hostOf('__proto__').domain, 'github.com');
    assert.equal(hostOf('constructor').domain, 'github.com');
    assert.equal(hostOf('gitee').domain, 'gitee.com');

    // parseStrictIds 批内跨平台大小写冲突阻断
    assert.throws(
      () => parseStrictIds(['Foo', 'foo'], { required: true }),
      (e) => e instanceof SkillServiceError && e.status === 400 && e.code === 'SKILL_INVALID_INPUT',
    );

    // locateSkills 拒绝含 .. 与前导点/下划线目录名
    const located = locateSkills([
      { type: 'blob', path: '../escape/SKILL.md' },
      { type: 'blob', path: '.hidden/SKILL.md' },
      { type: 'blob', path: '_private/SKILL.md' },
      { type: 'blob', path: 'good-skill/SKILL.md' },
    ], 'demo');
    assert.deepEqual(located, [{ id: 'good-skill', root: 'good-skill' }]);

    // createSkillPinnedDispatcher 对含私网 IP 或空数组 pinnedRecords 二次阻断（不抛 TypeError）
    const dPriv = createSkillPinnedDispatcher('example.com', {
      pinnedRecords: [{ address: '127.0.0.1', family: 4 }],
    });
    const dEmpty = createSkillPinnedDispatcher('example.com', { pinnedRecords: [] });
    await dPriv.close().catch(() => {});
    await dEmpty.close().catch(() => {});
  });

  await run('11. [R4-重要5/6+建议7/8] isSafeSkillRoot、check-updates 穿越/空分支拦截、proxyGet 跨源剥凭证/拒 http 重定向、file:// 脱敏与大日志截断', async () => {
    // 1. isSafeSkillRoot 校验 + POST /api/skills/check-updates 对 .. 路径与空 branch 零外呼拦截
    assert.equal(isSafeSkillRoot(''), true);
    assert.equal(isSafeSkillRoot('skills/my-skill'), true);
    for (const badRoot of ['../escape', '/abs/path', 'a\\b', 'a/../b', 'a//b', 'a\x00b', './x', 'skills/']) {
      assert.equal(isSafeSkillRoot(badRoot), false, `非法 root 须被拒: ${JSON.stringify(badRoot)}`);
    }
    const stubReqs = [];
    const fakeGh = http.createServer((req, res) => {
      stubReqs.push(req.url);
      res.writeHead(404);
      res.end();
    });
    const miniApp = express();
    miniApp.use(express.json());
    miniApp.use('/api', skillsRouter);
    const miniSrv = http.createServer(miniApp);
    await Promise.all([
      new Promise((r) => fakeGh.listen(0, '127.0.0.1', r)),
      new Promise((r) => miniSrv.listen(0, '127.0.0.1', r)),
    ]);
    const prevApi = process.env.CGUI_GITHUB_API_BASE;
    const prevRaw = process.env.CGUI_GITHUB_RAW_BASE;
    try {
      const ghUrl = `http://127.0.0.1:${fakeGh.address().port}`;
      process.env.CGUI_GITHUB_API_BASE = ghUrl;
      process.env.CGUI_GITHUB_RAW_BASE = ghUrl;
      await fs.mkdir(path.join(getSkillsDir(), 'bad-root-sk'), { recursive: true });
      await fs.writeFile(path.join(getSkillsDir(), 'bad-root-sk', 'SKILL.md'), '---\nname: bad-root-sk\n---\nhi\n');
      await fs.mkdir(path.join(getSkillsDir(), 'empty-br-sk'), { recursive: true });
      await fs.writeFile(path.join(getSkillsDir(), 'empty-br-sk', 'SKILL.md'), '---\nname: empty-br-sk\n---\nhi\n');
      await fs.mkdir(path.join(tmpHome, '.claude-gui'), { recursive: true });
      await fs.writeFile(path.join(tmpHome, '.claude-gui', 'skill-sources.json'), JSON.stringify({
        'bad-root-sk': { repo: 'acme/repo', branch: 'main', root: '../escape', host: 'github' },
        'empty-br-sk': { repo: 'acme/repo', branch: '', root: 'skills/x', host: 'github' },
      }));
      const resp = await fetch(`http://127.0.0.1:${miniSrv.address().port}/api/skills/check-updates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: '{}',
      });
      assert.equal(resp.status, 200);
      const data = await resp.json();
      assert.deepEqual(data.updates, {});
      assert.deepEqual(stubReqs, [], `check-updates 对非法 root 与空 branch 绝不得发出远端请求，实际: ${JSON.stringify(stubReqs)}`);
    } finally {
      if (prevApi === undefined) delete process.env.CGUI_GITHUB_API_BASE; else process.env.CGUI_GITHUB_API_BASE = prevApi;
      if (prevRaw === undefined) delete process.env.CGUI_GITHUB_RAW_BASE; else process.env.CGUI_GITHUB_RAW_BASE = prevRaw;
      fakeGh.closeAllConnections?.();
      miniSrv.closeAllConnections?.();
      await Promise.all([
        new Promise((r) => fakeGh.close(r)),
        new Promise((r) => miniSrv.close(r)),
      ]);
    }

    // 2. sanitizePublicErrorMessage 脱敏 file:// 与非白名单根引号路径；sanitizePluginErrorText 超大日志入口截断 < 50ms
    const sFileUrl = sanitizePublicErrorMessage('failed to open file:///Users/alice/secret/a.js and "/custom_root/my dir/secret.key"');
    assert.ok(!sFileUrl.includes('file://') && !sFileUrl.includes('/Users/alice') && !sFileUrl.includes('custom_root'), `未完全脱敏: ${sFileUrl}`);
    const t0 = performance.now();
    sanitizePluginErrorText('x'.repeat(300_000), 1024);
    assert.ok(performance.now() - t0 < 50, 'sanitizePluginErrorText 300KB 日志耗时须 < 50ms');

    // 3. proxyGet 真实本地 HTTP CONNECT 代理 + 双 HTTPS 源实测：拒绝 http: 重定向、跨源剥离 Authorization/Cookie、同源保留
    const certDir = await fs.mkdtemp(path.join(tmpHome, 'proxy-ca-'));
    const keyPath = path.join(certDir, 'key.pem');
    const certPath = path.join(certDir, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath,
      '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ], { stdio: 'ignore' });
    const [keyPem, certPem] = await Promise.all([fs.readFile(keyPath), fs.readFile(certPath)]);

    let seenCrossHeaders = null;
    let seenSameHeaders = null;
    const srvB = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
      seenCrossHeaders = req.headers;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok-b');
    });
    const srvA = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
      if (req.url === '/to-http') {
        res.writeHead(302, { Location: 'http://127.0.0.1:80/downgrade' });
        res.end();
        return;
      }
      if (req.url === '/to-cross') {
        res.writeHead(302, { Location: `https://127.0.0.1:${srvB.address().port}/dest` });
        res.end();
        return;
      }
      if (req.url === '/to-same') {
        res.writeHead(302, { Location: '/same-dest' });
        res.end();
        return;
      }
      if (req.url === '/same-dest') {
        seenSameHeaders = req.headers;
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok-same');
        return;
      }
      if (req.url === '/drop') {
        res.writeHead(200, { 'Content-Length': '100' });
        res.write('partial');
        res.socket.destroy();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const tunnels = new Set();
    const proxySrv = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
    proxySrv.on('connect', (req, clientSock, head) => {
      const [h, p] = String(req.url || '').split(':');
      tunnels.add(clientSock);
      const up = net.connect(Number(p), h, () => {
        clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) up.write(head);
        up.pipe(clientSock);
        clientSock.pipe(up);
      });
      tunnels.add(up);
      const dropBoth = () => {
        tunnels.delete(clientSock);
        tunnels.delete(up);
        if (!clientSock.destroyed) clientSock.destroy();
        if (!up.destroyed) up.destroy();
      };
      up.on('error', dropBoth);
      up.on('close', dropBoth);
      clientSock.on('error', dropBoth);
      clientSock.on('close', dropBoth);
    });

    await Promise.all([
      new Promise((r) => srvA.listen(0, '127.0.0.1', r)),
      new Promise((r) => srvB.listen(0, '127.0.0.1', r)),
      new Promise((r) => proxySrv.listen(0, '127.0.0.1', r)),
    ]);
    try {
      const proxyUrl = `http://127.0.0.1:${proxySrv.address().port}`;
      const portA = srvA.address().port;
      const secretHeaders = {
        Authorization: 'Bearer top-secret-token',
        'Proxy-Authorization': 'Basic c2VjcmV0',
        Cookie: 'sid=supersecret',
        'X-Custom': 'keep-me',
      };

      // A. 拒绝 302 降级到 http:
      await assert.rejects(
        () => proxyGet(`https://127.0.0.1:${portA}/to-http`, proxyUrl, { headers: secretHeaders, ca: certPem }),
        /非 HTTPS/,
      );

      // B. 跨源 302 强制剥离 Authorization / Proxy-Authorization / Cookie，保留普通头
      const crossRes = await proxyGet(`https://127.0.0.1:${portA}/to-cross`, proxyUrl, { headers: secretHeaders, ca: certPem });
      assert.equal(crossRes.status, 200);
      assert.equal(await crossRes.text(), 'ok-b');
      assert.equal(seenCrossHeaders.authorization, undefined, '跨源重定向须剥离 authorization');
      assert.equal(seenCrossHeaders['proxy-authorization'], undefined, '跨源重定向须剥离 proxy-authorization');
      assert.equal(seenCrossHeaders.cookie, undefined, '跨源重定向须剥离 cookie');
      assert.equal(seenCrossHeaders['x-custom'], 'keep-me');

      // C. 同源 302 保留 Authorization
      const sameRes = await proxyGet(`https://127.0.0.1:${portA}/to-same`, proxyUrl, { headers: secretHeaders, ca: certPem });
      assert.equal(sameRes.status, 200);
      assert.equal(seenSameHeaders.authorization, 'Bearer top-secret-token');

      // D. 响应流提前关闭不悬空 Promise，稳定 reject
      await assert.rejects(
        () => proxyGet(`https://127.0.0.1:${portA}/drop`, proxyUrl, { ca: certPem }),
      );
    } finally {
      for (const s of tunnels) { try { s.destroy(); } catch {} }
      tunnels.clear();
      proxySrv.closeAllConnections?.();
      srvA.closeAllConnections?.();
      srvB.closeAllConnections?.();
      await Promise.all([
        new Promise((r) => proxySrv.close(r)),
        new Promise((r) => srvA.close(r)),
        new Promise((r) => srvB.close(r)),
      ]);
    }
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
