#!/usr/bin/env node
// r268 (R228-3 + R228-5 + R228-8 + R228-10): 删会话锁+中止续接、遗留原生备份清理、续接 cwd 匹配与 worktree-state 边界 锁定测试
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r268-rewind-')));
process.env.HOME = path.join(TMP, 'home');
process.env.USERPROFILE = process.env.HOME;
process.env.CGUI_DISABLE_FILE_WATCHER = '1';
fs.mkdirSync(process.env.HOME, { recursive: true });

const lockMod = await import('../../server/services/session-op-lock.js');
const nativeMod = await import('../../server/services/native-file-rewind.js');
const restoreMod = await import('../../server/services/file-history-restore.js');

const sidOf = (n) => `26800000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const put = (file, content = 'hello') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

let passed = 0;

try {
  // T1 (R228-3): SESSION_OP_KINDS.delete + abortSideRewindsForSession + sessions.js 接入
  {
    assert.ok(Object.hasOwn(lockMod.SESSION_OP_KINDS, 'delete'), 'SESSION_OP_KINDS 须含 delete');
    assert.deepEqual(lockMod.SESSION_OP_KINDS.delete, { running: null, inUse: false });
    assert.equal(typeof nativeMod.abortSideRewindsForSession, 'function', 'native-file-rewind 须导出 abortSideRewindsForSession');

    // 验证 delete 与 rewind-files 在同一会话文件上互斥排队
    const proj = path.join(TMP, 'lock-proj');
    const sfile = put(path.join(proj, `${sidOf(1)}.jsonl`), '{}\n');
    const lock = lockMod.createSessionOpLock({ getChecks: () => ({ isRunning: () => false, registration: async () => 'none' }) });
    const order = [];
    let releaseFirst;
    const hold = new Promise((r) => { releaseFirst = r; });
    const p1 = lock.withSessionOp(sfile, 'rewind-files', async () => { order.push('rewind-start'); await hold; order.push('rewind-end'); });
    const p2 = lock.withSessionOp(sfile, 'delete', async () => { order.push('delete'); return 'deleted'; });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, ['rewind-start'], 'rewind-files 进行中时 delete 须排队等待');
    releaseFirst();
    await p1;
    assert.equal(await p2, 'deleted');
    assert.deepEqual(order, ['rewind-start', 'rewind-end', 'delete']);

    const sessionsSrc = fs.readFileSync(new URL('../../server/routes/sessions.js', import.meta.url), 'utf8');
    assert.match(sessionsSrc, /abortSideRewindsForSession/, 'sessions.js 删会话前须中止在跑续接进程');
    assert.match(sessionsSrc, /withSessionOp\([\s\S]*?'delete'/, 'sessions.js 删会话须包进 withSessionOp(..., "delete", ...)');
    passed += 1;
  }

  // T2 (R228-5): listOrphanNativeBackups + checkpoints.js 遗留原生备份接口 + SettingsPanel UI
  {
    assert.equal(typeof restoreMod.listOrphanNativeBackups, 'function', 'file-history-restore 须导出 listOrphanNativeBackups');
    const cfgDir = path.join(TMP, 'cfg-orphans');
    const sOrphan = sidOf(10);
    const sAliveJsonl = sidOf(11);
    const sInUse = sidOf(12);
    const sLink = sidOf(13);
    put(path.join(cfgDir, 'file-history', sOrphan, '0123456789abcdef@v1'), 'A'.repeat(200));
    put(path.join(cfgDir, 'file-history', sAliveJsonl, '0123456789abcdef@v1'), 'B'.repeat(300));
    put(path.join(cfgDir, 'projects', '-ws-a', `${sAliveJsonl}.jsonl`), '{}\n');
    put(path.join(cfgDir, 'file-history', sInUse, '0123456789abcdef@v1'), 'C'.repeat(400));
    if (process.platform !== 'win32') {
      const extDir = path.join(TMP, 'ext-target');
      put(path.join(extDir, '0123456789abcdef@v1'), 'D'.repeat(500));
      fs.symlinkSync(extDir, path.join(cfgDir, 'file-history', sLink));
    }

    const res = await restoreMod.listOrphanNativeBackups({
      configDir: cfgDir,
      registration: async (sid) => (sid === sInUse ? 'live' : 'none'),
    });
    assert.equal(res.totalBytes, 200, '只统计已删会话、无存活登记、非软链真目录');
    assert.equal(res.sessions.length, 1);
    assert.equal(res.sessions[0].sessionId, sOrphan);
    assert.equal(res.sessions[0].bytes, 200);
    assert.equal(res.sessions[0].fileCount, 1);

    const cpSrc = fs.readFileSync(new URL('../../server/routes/checkpoints.js', import.meta.url), 'utf8');
    assert.match(cpSrc, /\/native-file-backups\/stats/, 'checkpoints.js 须提供 GET /native-file-backups/stats');
    assert.match(cpSrc, /\/native-file-backups\/:sessionId/, 'checkpoints.js 须提供 DELETE /native-file-backups/:sessionId');
    assert.match(cpSrc, /removeNativeBackupDir/, '删除接口须复用 removeNativeBackupDir 三条件校验');

    const settingsSrc = fs.readFileSync(new URL('../../client/src/components/SettingsPanel.jsx', import.meta.url), 'utf8');
    assert.match(settingsSrc, /\/api\/native-file-backups\/stats/, 'CheckpointsTab 须请求 /api/native-file-backups/stats');
    assert.match(settingsSrc, /\/api\/native-file-backups\//, 'CheckpointsTab 须提供清理遗留原生备份操作');
    passed += 1;
  }

  // T3 (R228-8): selectRewindCwd 按本轮 realParentDir 从记录 cwd 候选中选出全匹配目录，挑不出回 409
  {
    assert.equal(typeof restoreMod.selectRewindCwd, 'function', 'file-history-restore 须导出 selectRewindCwd');
    const dirA = path.join(TMP, 'cwd-a');
    const dirB = path.join(TMP, 'cwd-b');
    fs.mkdirSync(path.join(dirA, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dirB, 'src'), { recursive: true });
    const realDirBSub = fs.realpathSync(path.join(dirB, 'src'));

    // 会话从 dirA 启动，之后在 dirB 续接；本轮备份的相对路径 src/app.js 的 realParentDir 落在 dirB/src
    const recordsMatchedB = [
      { type: 'user', uuid: 'u1', cwd: dirA, message: { role: 'user', content: 'hi' } },
      { type: 'user', uuid: 'u2', cwd: dirB, message: { role: 'user', content: 'edit' } },
      {
        type: 'file-history-snapshot',
        snapshot: {
          messageId: 'u2',
          trackedFileBackups: {
            'src/app.js': { backupFileName: '0123456789abcdef@v1', version: 1, realParentDir: realDirBSub },
          },
        },
      },
    ];
    const pickedB = await restoreMod.selectRewindCwd(recordsMatchedB, 'u2');
    assert.equal(pickedB.ok, true);
    assert.equal(pickedB.cwd, dirB, '应挑出与 realParentDir 全匹配的候选目录 dirB');

    // 全部候选都对不上 realParentDir -> 409 FILE_REWIND_CWD_MISMATCH
    const dirC = path.join(TMP, 'cwd-c');
    fs.mkdirSync(path.join(dirC, 'src'), { recursive: true });
    const recordsMismatch = [
      { type: 'user', uuid: 'u1', cwd: dirA, message: { role: 'user', content: 'hi' } },
      {
        type: 'file-history-snapshot',
        snapshot: {
          messageId: 'u1',
          trackedFileBackups: {
            'src/app.js': { backupFileName: '0123456789abcdef@v1', version: 1, realParentDir: fs.realpathSync(path.join(dirC, 'src')) },
          },
        },
      },
    ];
    const pickedFail = await restoreMod.selectRewindCwd(recordsMismatch, 'u1');
    assert.equal(pickedFail.ok, false);
    assert.equal(pickedFail.status, 409);
    assert.equal(pickedFail.code, 'FILE_REWIND_CWD_MISMATCH');
    assert.equal(pickedFail.error, '工作目录与备份登记对不上');

    const rewindRouteSrc = fs.readFileSync(new URL('../../server/routes/file-rewind.js', import.meta.url), 'utf8');
    assert.match(rewindRouteSrc, /selectRewindCwd/, 'file-rewind.js 起续接进程前须调用 selectRewindCwd');
    passed += 1;
  }

  // T4 (R228-10): planFileRestore 认可同仓库 worktree-state 中的 worktreePath，同时拒绝伪造的外部 worktreePath
  {
    const cfgDir = path.join(TMP, 'cfg-wt');
    const sid = sidOf(20);
    const repoRoot = path.join(TMP, 'repo');
    const subDir = path.join(repoRoot, 'packages', 'app'); // 从仓库子目录启动
    const wtDir = path.join(repoRoot, '.claude', 'worktrees', 'wt1'); // worktree 建在仓库根下（subDir 之外）
    const wtFile = put(path.join(wtDir, 'foo.txt'), 'wt-content');
    const outsideDir = path.join(TMP, 'unrelated-outside');
    const outsideFile = put(path.join(outsideDir, 'secret.txt'), 'nope');
    const backupName = 'abcdef0123456789@v1';
    put(path.join(cfgDir, 'file-history', sid, backupName), 'old-wt-content');

    const recordsWt = [
      { type: 'user', uuid: 'u1', cwd: subDir, message: { role: 'user', content: 'enter wt' } },
      {
        type: 'worktree-state',
        worktreeSession: {
          originalCwd: repoRoot,
          preEnterOriginalCwd: subDir,
          worktreePath: wtDir,
          worktreeName: 'wt1',
          sessionId: sid,
        },
      },
      {
        type: 'worktree-state',
        // 恶意/伪造：originalCwd 与会话无关，或 worktreePath 逃出 originalCwd
        worktreeSession: {
          originalCwd: repoRoot,
          preEnterOriginalCwd: subDir,
          worktreePath: outsideDir,
          worktreeName: 'evil',
          sessionId: sid,
        },
      },
      {
        type: 'file-history-snapshot',
        snapshot: {
          messageId: 'u1',
          trackedFileBackups: {
            'foo.txt': { backupFileName: backupName, version: 1, realParentDir: fs.realpathSync(wtDir) },
            [outsideFile]: { backupFileName: backupName, version: 1, realParentDir: fs.realpathSync(outsideDir) },
          },
        },
      },
    ];

    const planOk = await restoreMod.planFileRestore({
      records: recordsWt, sessionId: sid, messageUuid: 'u1', file: wtFile, configDir: cfgDir,
    });
    assert.equal(planOk.ok, true, '同仓库 worktree 下的文件应允许单文件恢复');
    assert.equal(planOk.plan.target, fs.realpathSync(wtFile));

    const planEvil = await restoreMod.planFileRestore({
      records: recordsWt, sessionId: sid, messageUuid: 'u1', file: outsideFile, configDir: cfgDir,
    });
    assert.equal(planEvil.ok, false, '逃出 originalCwd 的伪造 worktreePath 仍须 403 拒绝');
    assert.equal(planEvil.status, 403);
    assert.equal(planEvil.code, 'FILE_RESTORE_REJECTED');
    passed += 1;
  }

  console.log(`check-r268-rewind-lock-and-restore: PASS (${passed} groups)`);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
