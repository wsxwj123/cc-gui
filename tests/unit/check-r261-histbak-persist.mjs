#!/usr/bin/env node
// r261 (R209-2): 会话记录备份自动清理 goneMemory 跨重启持久化锁定测试
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'r261-hb-persist-'));
process.env.HOME = path.join(TMP, 'home');
process.env.USERPROFILE = process.env.HOME;
fs.mkdirSync(process.env.HOME, { recursive: true });

const M = await import('../../server/services/history-backup-retention.js');

const POSIX_PERMS = process.platform !== 'win32' && process.getuid?.() !== 0;
const CAN_LINK = process.platform !== 'win32';
const sidOf = (n) => `1111abcd-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tok = (c) => c.repeat(24);
const hb = (sid, ts, t = tok('a')) => `${sid}.jsonl.histbak-${ts}-${t}`;
const bakPlain = (sid) => `${sid}.jsonl.bak`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function put(dir, name, content = 'backup-data') {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}

async function waitFor(pred, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(25);
  }
  return pred();
}

let passed = 0;

try {
  // T1: 跨重启持久化 goneMemory —— 进程 1 首轮后关闭，进程 2 首轮即可删除已删会话备份
  {
    const root = path.join(TMP, 'R1');
    const ws = path.join(root, 'ws-gone');
    const sid = sidOf(1);
    const now = Date.now() - 3600_000;
    const autoName = hb(sid, now);
    const plainName = bakPlain(sid);
    put(ws, autoName);
    put(ws, plainName);
    const stateFile = path.join(TMP, 'state1', 'histbak-gone-state.json');

    // 进程 1：首轮延迟 150ms（确保首轮写盘后有充足时间 stop()，不会误触发同一进程的第二轮）
    const sched1 = M.scheduleHistoryBackupSweeps(root, { delayMs: 150, intervalMs: 600_000 }, { stateFile });
    // 等待状态文件落盘（表示首轮完成）
    const wrote = await waitFor(() => fs.existsSync(stateFile));
    sched1.stop();
    assert.equal(wrote, true, '首轮 sweep 完成后应原子落盘 goneMemory 状态文件');
    assert.equal(fs.existsSync(path.join(ws, autoName)), true, '首轮只记 pendingGone，不直接删除');
    assert.equal(fs.existsSync(path.join(ws, plainName)), true, '.jsonl.bak 不参与自动清理');
    if (POSIX_PERMS) {
      const mode = fs.statSync(stateFile).mode & 0o777;
      assert.equal(mode, 0o600, `状态文件权限应为 0600，实际为 ${mode.toString(8)}`);
    }
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.ok(Array.isArray(saved.entries) && saved.entries.includes(`ws-gone/${sid}`), '状态文件应记录 ws-gone/<sid>');

    // 进程 2：全新排程（模拟重启应用），同样只跑首轮（delayMs: 150）
    const sched2 = M.scheduleHistoryBackupSweeps(root, { delayMs: 150, intervalMs: 600_000 }, { stateFile });
    const removed = await waitFor(() => !fs.existsSync(path.join(ws, autoName)));
    sched2.stop();
    assert.equal(removed, true, '重启后的首轮 sweep 应从状态文件恢复 goneMemory 并直接删除已删会话备份');
    assert.equal(fs.existsSync(path.join(ws, plainName)), true, '.jsonl.bak 仍应保留');
    passed += 1;
  }

  // T2: 相对路径 stateFile 拒绝；损坏 JSON / 符号链接安全降级
  {
    const root = path.join(TMP, 'R2');
    fs.mkdirSync(root, { recursive: true });
    assert.throws(
      () => M.scheduleHistoryBackupSweeps(root, { delayMs: 1000, intervalMs: 60_000 }, { stateFile: 'rel/state.json' }),
      TypeError,
      '相对路径 stateFile 必须抛 TypeError',
    );

    const ws = path.join(root, 'ws-corrupt');
    const sid = sidOf(2);
    const autoName = hb(sid, Date.now() - 3600_000);
    put(ws, autoName);
    const corruptState = path.join(TMP, 'state2', 'corrupt.json');
    fs.mkdirSync(path.dirname(corruptState), { recursive: true });
    fs.writeFileSync(corruptState, '{not-valid-json');

    const sched = M.scheduleHistoryBackupSweeps(root, { delayMs: 150, intervalMs: 600_000 }, { stateFile: corruptState });
    const healed = await waitFor(() => {
      try {
        const d = JSON.parse(fs.readFileSync(corruptState, 'utf8'));
        return Array.isArray(d.entries) && d.entries.includes(`ws-corrupt/${sid}`);
      } catch { return false; }
    });
    sched.stop();
    assert.equal(healed, true, '损坏状态文件应安全降级为空集并在首轮完成后写回有效状态');
    assert.equal(fs.existsSync(path.join(ws, autoName)), true, '损坏状态文件降级后首轮绝不多删');

    if (CAN_LINK) {
      const victim = path.join(TMP, 'victim.txt');
      fs.writeFileSync(victim, 'DO_NOT_TOUCH');
      const linkState = path.join(TMP, 'state2', 'symlink.json');
      fs.symlinkSync(victim, linkState);
      const schedLink = M.scheduleHistoryBackupSweeps(root, { delayMs: 0, intervalMs: 600_000 }, { stateFile: linkState });
      await sleep(150);
      schedLink.stop();
      assert.equal(fs.readFileSync(victim, 'utf8'), 'DO_NOT_TOUCH', 'stateFile 为符号链接时严禁覆盖目标文件');
    }
    passed += 1;
  }

  // T3: 根目录读取失败（sweep 返回 null）时清空持久化状态，保证保守（从头算两轮）
  if (POSIX_PERMS) {
    const root = path.join(TMP, 'R3-unreadable');
    fs.mkdirSync(root, { recursive: true });
    const stateFile = path.join(TMP, 'state3', 'histbak-gone-state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, entries: [`ws-x/${sidOf(3)}`] }), { mode: 0o600 });
    fs.chmodSync(root, 0o000);
    try {
      const sched = M.scheduleHistoryBackupSweeps(root, { delayMs: 0, intervalMs: 600_000 }, { stateFile });
      const cleared = await waitFor(() => {
        if (!fs.existsSync(stateFile)) return true;
        try {
          const d = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
          return Array.isArray(d.entries) && d.entries.length === 0;
        } catch { return false; }
      });
      sched.stop();
      assert.equal(cleared, true, 'sweep 失败时应清空持久化 goneMemory，避免下次误删');
    } finally {
      fs.chmodSync(root, 0o700);
    }
    passed += 1;
  }

  // T4: server/index.js 接入持久化状态文件路径
  {
    const idxSrc = fs.readFileSync(new URL('../../server/index.js', import.meta.url), 'utf8');
    const m = idxSrc.match(/scheduleHistoryBackupSweeps\(([\s\S]*?)\);/);
    assert.ok(m, 'server/index.js 必须调用 scheduleHistoryBackupSweeps');
    assert.match(m[1], /stateFile/, 'server/index.js 必须向 scheduleHistoryBackupSweeps 传入 stateFile');
    assert.match(m[1], /histbak-gone-state\.json/, '状态文件应落在 ~/.claude-gui/histbak-gone-state.json');
    passed += 1;
  }

  console.log(`check-r261-histbak-persist: PASS (${passed} groups)`);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
