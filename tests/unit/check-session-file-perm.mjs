#!/usr/bin/env node
// 单测:改写会话记录与写历史操作备份保留原文件权限(至少 0600)。
// 覆盖:sessions.js writeJsonlAtomic 写回后权限沿用原文件(0600→0600、0640→0640、0644→0644;原文件不存在按 0600);
//      session-history.js 写备份的备份文件权限沿用原记录(0600→0600、0644→0644;原记录不存在按 0600)。
// 隔离:HOME / USERPROFILE / CLAUDE_CONFIG_DIR 在 import 之前指到临时目录,绝不碰真实 ~/.claude。
// Run: node tests/unit/check-session-file-perm.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.platform === 'win32') {
  console.log('check-session-file-perm: skipped on win32 (POSIX 权限位)');
  process.exit(0);
}

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-file-perm-')));
process.env.HOME = TMP;
process.env.USERPROFILE = TMP;
process.env.CLAUDE_CONFIG_DIR = path.join(TMP, '.claude');
process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
assert.equal(os.homedir(), TMP, '家目录隔离没生效,不往下跑');

const { registerR151bSdkStub } = await import('./helpers/r151b-sdk-stub.mjs');
registerR151bSdkStub();
const { writeJsonlAtomic } = await import('../../server/routes/sessions.js');
const SH = await import('../../server/routes/session-history.js');

const DIR = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'perm-test');
fs.mkdirSync(DIR, { recursive: true });
const modeOf = (f) => fs.statSync(f).mode & 0o777;
const show = (m) => '0' + m.toString(8);
let passed = 0;
const eq = (a, b, msg) => { assert.equal(a, b, msg); passed += 1; };

// ── 1. 默认 umask(022)下:原文件不存在时新建的会话记录与备份按 0600(此时默认创建会得 0644,能鉴别) ──
{
  const file = path.join(DIR, 'w-new.jsonl');
  await writeJsonlAtomic(file, '{"b":2}\n');
  eq(modeOf(file), 0o600, 'writeJsonlAtomic 原文件不存在时按 0600 写');
}
const backupOf = (ref, sid) => {
  const [, ts36, token] = ref.split('-');
  return path.join(DIR, `${sid}.jsonl.histbak-${parseInt(ts36, 36)}-${token}`);
};
{
  const sid = '00000251-0000-4000-8000-000000000099';
  const file = path.join(DIR, `${sid}.jsonl`);
  const ref = await SH.__writeHistoryBackup(file, 'RAW', { sid, projectHash: 'perm-test', principal: 'local' });
  eq(modeOf(backupOf(ref, sid)), 0o600, '原文件不存在(取不到权限)时备份按 0600 写');
}

// ── 2. 收窄 umask 到 077 再验:创建权限会被 umask 裁掉组/其他位,只有 chmod 兜底才能保留原权限 ──
// 0000(权限位为空)按 0600 落盘;只读 0400 照原样保留。
const OLD_UMASK = process.umask(0o077);
try {
  for (const [orig, want] of [[0o600, 0o600], [0o640, 0o640], [0o644, 0o644], [0o400, 0o400], [0o000, 0o600]]) {
    const file = path.join(DIR, `w-${orig.toString(8)}.jsonl`);
    fs.writeFileSync(file, 'old\n');
    fs.chmodSync(file, orig);
    await writeJsonlAtomic(file, '{"a":1}\n');
    eq(modeOf(file), want, `writeJsonlAtomic 改写后保留原权限 ${orig === 0 ? '0000(落 0600)' : show(orig)}`);
    eq(fs.readFileSync(file, 'utf8'), '{"a":1}\n', `writeJsonlAtomic 内容写对(结尾换行) ${show(orig)}`);
    eq(fs.readdirSync(DIR).filter((n) => n.includes('.tmp-trim-')).length, 0, 'writeJsonlAtomic 不留临时文件');
  }
  for (const [orig, want] of [[0o600, 0o600], [0o640, 0o640], [0o644, 0o644], [0o400, 0o400], [0o000, 0o600]]) {
    const sid = `00000252-0000-4000-8000-${String(orig).padStart(12, '0')}`;
    const file = path.join(DIR, `${sid}.jsonl`);
    fs.writeFileSync(file, 'REC\n');
    fs.chmodSync(file, orig);
    const ref = await SH.__writeHistoryBackup(file, 'RAW-BACKUP', { sid, projectHash: 'perm-test', principal: 'local' });
    const bak = backupOf(ref, sid);
    assert.ok(fs.existsSync(bak), '备份文件生成');
    eq(modeOf(bak), want, `写备份沿用原会话记录权限 ${orig === 0 ? '0000(落 0600)' : show(orig)}`);
    eq(fs.readFileSync(bak, 'utf8'), 'RAW-BACKUP', '备份内容原样');
  }
} finally {
  process.umask(OLD_UMASK);
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`check-session-file-perm: all passed (${passed} 项)`);
