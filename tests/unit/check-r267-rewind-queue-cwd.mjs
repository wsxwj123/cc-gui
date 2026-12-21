#!/usr/bin/env node
// r267 (R228-4 + R228-6) 锁定测试:
// 1. R228-4: session-op-lock.js 扩展支持 hasQueuedWork(sessionId) 检查,对 rewind-files / restore-file
//    在有排队工作时返回 409 SESSION_RUNNING,rewind-preview 不拦;chat.js 注册 setSessionOpChecks 时传入 hasQueuedWork。
// 2. R228-6: session-history.js 的 probeRewind 不再盲取最后一条 cwd(sdkDirOf),而是通过导出辅助函数
//    selectProbeCwd 优先选存在且能换算出当前会话 projectHash 的 cwdFromHead,不成再回落 sdkReadDirFor。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSessionOpLock } from '../../server/services/session-op-lock.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'cgui-r267-')));

try {
  // ── 1. R228-4: createSessionOpLock hasQueuedWork 拦 rewind-files / restore-file ──
  {
    const sid = '11111111-1111-4111-8111-111111111111';
    const file = join(TMP, `${sid}.jsonl`);
    let queued = true;
    const lock = createSessionOpLock({
      getChecks: () => ({
        isRunning: () => false,
        hasQueuedWork: () => queued,
        registration: async () => 'none',
      }),
    });
    let ran = 0;
    const r1 = await lock.withSessionOp(file, 'rewind-files', async () => { ran += 1; return { ok: true }; });
    assert.equal(r1.status, 409, 'R228-4: rewind-files 有排队消息时须回 409');
    assert.equal(r1.code, 'SESSION_RUNNING');
    assert.equal(ran, 0);

    const r2 = await lock.withSessionOp(file, 'restore-file', async () => { ran += 1; return { ok: true }; });
    assert.equal(r2.status, 409, 'R228-4: restore-file 有排队消息时须回 409');
    assert.equal(r2.code, 'SESSION_RUNNING');
    assert.equal(ran, 0);

    // rewind-preview 只读不拦
    const r3 = await lock.withSessionOp(file, 'rewind-preview', async () => { ran += 1; return { ok: true }; });
    assert.equal(r3.ok, true, 'R228-4: rewind-preview 不应被排队消息拦截');
    assert.equal(ran, 1);

    // 无排队消息时放行
    queued = false;
    const r4 = await lock.withSessionOp(file, 'rewind-files', async () => { ran += 1; return { ok: true }; });
    assert.equal(r4.ok, true);
    assert.equal(ran, 2);

    // chat.js 接线守卫:setSessionOpChecks 传入 hasQueuedWork
    const chatSrc = readFileSync(join(REPO, 'server/routes/chat.js'), 'utf8');
    const regIdx = chatSrc.indexOf('setSessionOpChecks(');
    assert.ok(regIdx > 0, '能定位 chat.js setSessionOpChecks 调用');
    assert.ok(chatSrc.slice(regIdx, regIdx + 450).includes('hasQueuedWork'), 'R228-4: chat.js setSessionOpChecks 须传入 hasQueuedWork');
  }

  // ── 2. R228-6: selectProbeCwd 优先同 projectHash 且存在的 cwdFromHead ───────
  {
    const shMod = await import('../../server/routes/session-history.js');
    assert.equal(typeof shMod.selectProbeCwd, 'function', 'R228-6: session-history.js 须导出 selectProbeCwd');
    const headDir = join(TMP, 'real-ws');
    const vanishedDir = join(TMP, 'deleted-worktree');
    mkdirSync(headDir, { recursive: true });
    // vanishedDir 故意不创建(模拟模型中途 cd 进临时目录或已删除的 worktree)
    const { resolveProjectDirName } = await import('../../server/utils/safe-path.js');
    const hash = (await resolveProjectDirName(headDir)).name;
    const fakeFile = join(TMP, 'projects', hash, '11111111-1111-4111-8111-111111111111.jsonl');
    const records = [
      { type: 'user', cwd: headDir, uuid: 'u1' },
      { type: 'assistant', cwd: vanishedDir, uuid: 'a1' },
    ];
    const picked = await shMod.selectProbeCwd(records, fakeFile);
    assert.equal(picked, headDir, 'R228-6: 尾条 cwd 目录已被删时,应选中存在且同 projectHash 的 cwdFromHead');

    // 复制到新项目目录并续接:headDir 换算不出新 projectHash,应选匹配新 projectHash 且存在的续接目录
    const newDir = join(TMP, 'copied-ws');
    mkdirSync(newDir, { recursive: true });
    const newHash = (await resolveProjectDirName(newDir)).name;
    const copiedFile = join(TMP, 'projects', newHash, '11111111-1111-4111-8111-111111111111.jsonl');
    const copiedRecs = [
      { type: 'user', cwd: headDir, uuid: 'u1' },
      { type: 'user', cwd: newDir, uuid: 'u2' },
    ];
    const picked2 = await shMod.selectProbeCwd(copiedRecs, copiedFile);
    assert.equal(picked2, newDir, 'R228-6: 会话复制到新目录续接时,应选中匹配新 projectHash 的 cwd');

    const shSrc = readFileSync(join(REPO, 'server/routes/session-history.js'), 'utf8');
    const probeIdx = shSrc.indexOf('async function probeRewind(');
    assert.ok(probeIdx > 0);
    assert.ok(shSrc.slice(probeIdx, probeIdx + 500).includes('selectProbeCwd('), 'R228-6: probeRewind 须改调 selectProbeCwd');
  }
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

console.log('check-r267-rewind-queue-cwd: PASS');
