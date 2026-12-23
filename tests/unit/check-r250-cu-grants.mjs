#!/usr/bin/env node
// r250 T3 —— 授权 v2 存储(cu-grants.js):v1 仅读内存迁移、首次写回逐字节备份且不覆盖已有备份、
// 禁止项剔除、应用 foreground 丢弃、v2 规范化/权限/原子写、前台到期恢复(未到期保留、过期/非法清零并备份)、
// state.json 默认 thirdPartyLoad=true 与 legacy 迁移辅助。
// 做法同既有 r154 单测:子进程 + q8-helpers/cu-preload.mjs 把家目录指到临时目录,绝不碰真实 ~/.claude-gui;
// 第一次读写前先自检文件落在假家目录下。
//
// 跑法:node tests/unit/check-r250-cu-grants.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const PRELOAD = pathToFileURL(join(HERE, 'q8-helpers', 'cu-preload.mjs')).href;
const GRANTS_URL = pathToFileURL(join(ROOT, 'server', 'computer-use', 'cu-grants.js')).href;

let passed = 0;
let failed = 0;
function check(id, title, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok   ${id} ${title}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${id} ${title}\n     ${e.message}`);
  }
}

const base = fs.mkdtempSync(join(os.tmpdir(), 'r250-grants-'));
let child;
try {
  const SCRIPT = `
import fs from 'node:fs';
import { join } from 'node:path';
const G = await import(process.env.R250_GRANTS);
const HOME = process.env.CU_TEST_HOME;
const out = { underHome: G.GRANTS_FILE.startsWith(HOME) && G.STATE_FILE.startsWith(HOME) };
if (!out.underHome) { process.stdout.write(JSON.stringify(out)); process.exit(0); }
const POSIX = process.platform !== 'win32';
const NOW = Date.parse('2026-06-01T00:00:00.000Z');
const dir = G.RUNTIME_DIR;
fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
try { fs.chmodSync(dir, 0o755); } catch {}
const mode = (p) => (fs.statSync(p).mode & 0o777);
const bytes = (p) => fs.readFileSync(p);
const listing = () => fs.readdirSync(dir).sort();
const writeRaw = (p, text) => fs.writeFileSync(p, text);
const unlinkIf = (p) => { try { fs.unlinkSync(p); } catch {} };

const rawV1 = JSON.stringify({
  version: 1,
  screenScope: { granted: true, grantedAt: '2026-01-01T00:00:00.000Z' },
  apps: {
    'com.apple.TextEdit': { name: 'TextEdit', grantedAt: '2026-01-02T00:00:00.000Z',
      foreground: { grantedAt: '2026-01-02T00:00:00.000Z', expiresAt: '2026-01-02T04:00:00.000Z' } },
    'com.apple.Terminal': { name: 'Terminal', grantedAt: '2026-01-02T00:00:00.000Z' },
    'com.claudegui.desktop': { name: 'CC-GUI', grantedAt: '2026-01-02T00:00:00.000Z' },
    'com.apple.Notes': { name: 'Notes', grantedAt: '2026-01-03T00:00:00.000Z' },
  },
}, null, 3) + '\\n';

// ── A: v1 仅读迁移,不写盘 ──
writeRaw(G.GRANTS_FILE, rawV1);
const beforeList = listing();
const g1 = G.readGrants({ now: NOW, platformName: 'darwin' });
out.readV1 = {
  version: g1.version,
  screenScope: g1.screenScope,
  clipboard: g1.clipboard,
  browserProfile: g1.browserProfile,
  foreground: g1.foreground,
  apps: Object.keys(g1.apps).sort(),
  textEdit: g1.apps['com.apple.TextEdit'],
  bytesUnchanged: bytes(G.GRANTS_FILE).toString('utf8') === rawV1,
  listUnchanged: JSON.stringify(listing()) === JSON.stringify(beforeList),
  noBackup: !fs.existsSync(G.GRANTS_V1_BACKUP_FILE) && !fs.existsSync(G.GRANTS_BACKUP_FILE),
};
const again = G.readGrants({ now: NOW, platformName: 'darwin' });
out.readV1Stable = JSON.stringify(again) === JSON.stringify(g1);
out.pruneOnV1 = G.pruneForbiddenGrants({ platformName: 'darwin' });
out.pruneOnV1KeptDisk = bytes(G.GRANTS_FILE).toString('utf8') === rawV1 && !fs.existsSync(G.GRANTS_V1_BACKUP_FILE);
const eff = G.effectiveGrants({
  version: 2,
  screenScope: { granted: true, grantedAt: 't' },
  apps: {
    'com.apple.Terminal': { name: 'Terminal', grantedAt: 't' },
    'com.apple.TextEdit': { name: 'TextEdit', grantedAt: 't' },
  },
}, 'darwin');
out.effective = { keys: Object.keys(eff.apps), screen: eff.screenScope.granted, entries: G.effectiveAppEntries(eff, 'darwin').map(([id]) => id) };

// ── B: v1 首次写回:逐字节备份 + v2 + 权限 + 原子(无残留 tmp) ──
const migrated = G.readGrants({ now: NOW, platformName: 'darwin' });
migrated.clipboard = { granted: true, grantedAt: '2026-02-01T00:00:00.000Z' };
const written = G.writeGrants(migrated, { platformName: 'darwin', now: NOW });
const diskV2 = JSON.parse(bytes(G.GRANTS_FILE).toString('utf8'));
out.firstWrite = {
  backupBytesExact: fs.existsSync(G.GRANTS_V1_BACKUP_FILE) && bytes(G.GRANTS_V1_BACKUP_FILE).toString('utf8') === rawV1,
  diskVersion: diskV2.version,
  keyOrder: Object.keys(diskV2),
  clipboard: diskV2.clipboard,
  screenScope: diskV2.screenScope,
  apps: Object.keys(diskV2.apps).sort(),
  appForegroundGone: Object.values(diskV2.apps).every((e) => !('foreground' in e)),
  returnedClipboard: written.clipboard.granted,
  fileMode: POSIX ? mode(G.GRANTS_FILE) : null,
  dirMode: POSIX ? mode(dir) : null,
  backupMode: POSIX ? mode(G.GRANTS_V1_BACKUP_FILE) : null,
  leftoverTmp: listing().filter((f) => f.endsWith('.tmp')),
};

// 已存在 v1 备份不覆盖
const rawV1b = JSON.stringify({ version: 1, screenScope: { granted: false, grantedAt: null }, apps: { 'com.apple.Preview': { name: 'Preview', grantedAt: 't' } } });
writeRaw(G.GRANTS_FILE, rawV1b);
G.writeGrants({ version: 2, screenScope: { granted: false, grantedAt: null }, apps: { 'com.apple.Preview': { name: 'Preview', grantedAt: 't' } } }, { platformName: 'darwin' });
out.backupNotOverwritten = bytes(G.GRANTS_V1_BACKUP_FILE).toString('utf8') === rawV1;
out.afterSecondWriteVersion = JSON.parse(bytes(G.GRANTS_FILE).toString('utf8')).version;

// ── C: v2 读规范化 + 读时实算前台 ──
const v2rawText = '{"version":2,"screenScope":{"granted":true,"grantedAt":"t"},'
  + '"clipboard":{"granted":false,"grantedAt":"x"},"browserProfile":{"granted":true,"grantedAt":"b"},'
  + '"foreground":{"granted":true,"grantedAt":"2026-06-01T00:00:00.000Z","expiresAt":"2026-06-01T01:00:00.000Z"},'
  + '"extra":"drop me","apps":{'
  + '"__proto__":{"name":"P","grantedAt":null},'
  + '"constructor":{"name":"C","grantedAt":null},'
  + '"com.apple.bad,key":{"name":"X","grantedAt":null},'
  + '" com.apple.Notes":{"name":"' + 'N'.repeat(5000) + '","grantedAt":"t","foreground":{"granted":true}},'
  + '"com.apple.TextEdit":{"name":"TextEdit","grantedAt":"t"}}}';
writeRaw(G.GRANTS_FILE, v2rawText);
const v2g = G.readGrants({ now: NOW, platformName: 'darwin' });
const v2expired = G.readGrants({ now: NOW + 2 * 3600_000, platformName: 'darwin' });
out.v2Read = {
  version: v2g.version,
  protoOk: Object.getPrototypeOf(v2g.apps) === Object.prototype,
  keys: Object.keys(v2g.apps).sort(),
  notesNameLen: v2g.apps['com.apple.Notes'].name.length,
  notesHasForeground: 'foreground' in v2g.apps['com.apple.Notes'],
  foreground: v2g.foreground,
  expiresAtKept: v2g.foreground.expiresAt === '2026-06-01T01:00:00.000Z',
  grantedNow: G.foregroundGranted(v2g, NOW),
  remainingNow: G.foregroundRemainingMs(v2g, NOW),
  effectiveNow: G.effectiveForeground(v2g, NOW),
  effectiveExpired: G.effectiveForeground(v2g, NOW + 3600_000),
  expiredView: v2expired.foreground,
  diskUnchanged: bytes(G.GRANTS_FILE).toString('utf8') === v2rawText,
};
// writeGrants 写规范化后的 v2(字段顺序固定、多余字段丢弃)
const retW = G.writeGrants({ version: 2, extra: 1, foreground: { granted: false, grantedAt: 'x', expiresAt: 'y' }, apps: { 'com.apple.TextEdit': { name: 'T', grantedAt: 't', foreground: { granted: true } } } }, { platformName: 'darwin', now: NOW });
const v2written = JSON.parse(bytes(G.GRANTS_FILE).toString('utf8'));
out.writeNorm = {
  keyOrder: Object.keys(v2written),
  foreground: v2written.foreground,
  appKeys: Object.keys(v2written.apps),
  appEntry: v2written.apps['com.apple.TextEdit'],
  returnedForeground: retW.foreground,
};

// ── D: 前台到期恢复 ──
writeRaw(G.GRANTS_V1_BACKUP_FILE, 'V1-KEEP');
const expiredAt = new Date(NOW - 1000).toISOString();
const expiredV2 = JSON.stringify({
  version: 2,
  screenScope: { granted: true, grantedAt: 's' },
  clipboard: { granted: true, grantedAt: 'c' },
  browserProfile: { granted: false, grantedAt: null },
  foreground: { granted: true, grantedAt: 'g', expiresAt: expiredAt },
  apps: { 'com.apple.TextEdit': { name: 'TextEdit', grantedAt: 't' } },
}, null, 2) + '\\n';
writeRaw(G.GRANTS_FILE, expiredV2);
const rExpired = G.restoreForegroundOnStartup({ now: NOW, platformName: 'darwin' });
const diskAfterExpired = JSON.parse(bytes(G.GRANTS_FILE).toString('utf8'));
out.expiredRestore = {
  cleared: rExpired.cleared,
  active: rExpired.active,
  expiresAt: rExpired.expiresAt,
  remainingMs: rExpired.remainingMs,
  backupPath: rExpired.backupPath,
  backupExact: bytes(G.GRANTS_BACKUP_FILE).toString('utf8') === expiredV2,
  v1BackupUntouched: bytes(G.GRANTS_V1_BACKUP_FILE).toString('utf8') === 'V1-KEEP',
  diskForeground: diskAfterExpired.foreground,
  diskClipboard: diskAfterExpired.clipboard.granted,
  diskScreen: diskAfterExpired.screenScope.granted,
  diskApps: Object.keys(diskAfterExpired.apps),
  grantsForeground: rExpired.grants.foreground,
  backupMode: POSIX ? mode(G.GRANTS_BACKUP_FILE) : null,
};

const badV2 = JSON.stringify({
  version: 2,
  screenScope: { granted: false, grantedAt: null },
  clipboard: { granted: false, grantedAt: null },
  browserProfile: { granted: false, grantedAt: null },
  foreground: { granted: true, grantedAt: 'g', expiresAt: 'not-a-date' },
  apps: {},
});
writeRaw(G.GRANTS_FILE, badV2);
const rBad = G.restoreForegroundOnStartup({ now: NOW, platformName: 'darwin' });
out.badRestore = {
  cleared: rBad.cleared,
  active: rBad.active,
  backupExact: bytes(G.GRANTS_BACKUP_FILE).toString('utf8') === badV2,
  diskForeground: JSON.parse(bytes(G.GRANTS_FILE).toString('utf8')).foreground,
  v1BackupUntouched: bytes(G.GRANTS_V1_BACKUP_FILE).toString('utf8') === 'V1-KEEP',
};

const nullExpV2 = JSON.stringify({
  version: 2,
  screenScope: { granted: false, grantedAt: null },
  clipboard: { granted: false, grantedAt: null },
  browserProfile: { granted: false, grantedAt: null },
  foreground: { granted: true, grantedAt: 'g', expiresAt: null },
  apps: {},
});
writeRaw(G.GRANTS_FILE, nullExpV2);
const rNull = G.restoreForegroundOnStartup({ now: NOW, platformName: 'darwin' });
out.nullExpRestore = {
  cleared: rNull.cleared,
  backupExact: bytes(G.GRANTS_BACKUP_FILE).toString('utf8') === nullExpV2,
  diskForeground: JSON.parse(bytes(G.GRANTS_FILE).toString('utf8')).foreground,
};

const futureIso = new Date(NOW + 30 * 60_000).toISOString();
const futureV2 = JSON.stringify({
  version: 2,
  screenScope: { granted: true, grantedAt: 's' },
  clipboard: { granted: false, grantedAt: null },
  browserProfile: { granted: false, grantedAt: null },
  foreground: { granted: true, grantedAt: 'g', expiresAt: futureIso },
  apps: { 'com.apple.TextEdit': { name: 'TextEdit', grantedAt: 't' } },
}, null, 2) + '\\n';
writeRaw(G.GRANTS_FILE, futureV2);
const backupBeforeFuture = bytes(G.GRANTS_BACKUP_FILE).toString('utf8');
const r1 = G.restoreForegroundOnStartup({ now: NOW, platformName: 'darwin' });
const r2 = G.restoreForegroundOnStartup({ now: NOW + 5 * 60_000, platformName: 'darwin' });
out.futureRestore = {
  cleared1: r1.cleared, active1: r1.active, expiresAt1: r1.expiresAt, remaining1: r1.remainingMs, backupPath1: r1.backupPath,
  cleared2: r2.cleared, active2: r2.active, expiresAt2: r2.expiresAt, remaining2: r2.remainingMs,
  diskUnchanged: bytes(G.GRANTS_FILE).toString('utf8') === futureV2,
  backupNotRewritten: bytes(G.GRANTS_BACKUP_FILE).toString('utf8') === backupBeforeFuture,
  v1BackupUntouched: bytes(G.GRANTS_V1_BACKUP_FILE).toString('utf8') === 'V1-KEEP',
  grantsForeground: r2.grants.foreground,
};

const falseV2 = JSON.stringify({
  version: 2,
  screenScope: { granted: false, grantedAt: null },
  clipboard: { granted: false, grantedAt: null },
  browserProfile: { granted: false, grantedAt: null },
  foreground: { granted: false, grantedAt: null, expiresAt: null },
  apps: {},
});
writeRaw(G.GRANTS_FILE, falseV2);
const rFalse = G.restoreForegroundOnStartup({ now: NOW, platformName: 'darwin' });
out.falseRestore = {
  cleared: rFalse.cleared, active: rFalse.active, expiresAt: rFalse.expiresAt, backupPath: rFalse.backupPath,
  diskUnchanged: bytes(G.GRANTS_FILE).toString('utf8') === falseV2,
};

// 启动恢复遇到 v1:只在内存迁移,不写盘
writeRaw(G.GRANTS_FILE, rawV1);
const rV1 = G.restoreForegroundOnStartup({ now: NOW, platformName: 'darwin' });
out.v1Restore = {
  cleared: rV1.cleared, active: rV1.active, apps: Object.keys(rV1.grants.apps).sort(),
  diskUnchanged: bytes(G.GRANTS_FILE).toString('utf8') === rawV1,
  v1BackupUntouched: bytes(G.GRANTS_V1_BACKUP_FILE).toString('utf8') === 'V1-KEEP',
};

// ── E: 备份失败不写坏原文件(让备份路径被目录占用,无法建立安全备份时必须中止写回) ──
unlinkIf(G.GRANTS_V1_BACKUP_FILE);
writeRaw(G.GRANTS_FILE, rawV1);
fs.mkdirSync(G.GRANTS_V1_BACKUP_FILE);
let backupErr = null;
try { G.writeGrants({ version: 2, apps: {} }, { platformName: 'darwin' }); } catch (e) { backupErr = String(e.message || e); }
out.backupFail = {
  threw: backupErr !== null,
  originalIntact: bytes(G.GRANTS_FILE).toString('utf8') === rawV1,
  isDirectory: fs.statSync(G.GRANTS_V1_BACKUP_FILE).isDirectory(),
  leftoverTmp: listing().filter((f) => f.endsWith('.tmp')),
};
fs.rmdirSync(G.GRANTS_V1_BACKUP_FILE);

// ── E2: now 校验(非法 now fail-closed,Date 可用) ──
writeRaw(G.GRANTS_FILE, futureV2);
unlinkIf(G.GRANTS_V1_BACKUP_FILE);
unlinkIf(G.GRANTS_BACKUP_FILE);
const fgView = { version: 2, foreground: { granted: true, grantedAt: 'g', expiresAt: futureIso } };
const invalidNows = [NaN, Infinity, -Infinity, '2026-06-01T00:00:00.000Z', {}, [], true, new Date('bad'), () => NOW];
out.nowValidation = invalidNows.map((bad) => ({
  eff: G.effectiveForeground(fgView, bad),
  granted: G.foregroundGranted(fgView, bad),
  remaining: G.foregroundRemainingMs(fgView, bad),
}));
let restoreBadNowThrew = false;
let rBadNow = null;
try { rBadNow = G.restoreForegroundOnStartup({ now: 'toString', platformName: 'darwin' }); } catch { restoreBadNowThrew = true; }
out.badNowRestore = {
  threw: restoreBadNowThrew,
  active: rBadNow && rBadNow.active,
  cleared: rBadNow && rBadNow.cleared,
  remainingMs: rBadNow && rBadNow.remainingMs,
  expiresAt: rBadNow && rBadNow.expiresAt,
  backupPath: rBadNow && rBadNow.backupPath,
  grantsForeground: rBadNow && rBadNow.grants.foreground,
  diskUnchanged: bytes(G.GRANTS_FILE).toString('utf8') === futureV2,
  noBackup: !fs.existsSync(G.GRANTS_BACKUP_FILE),
};
const rDateNow = G.restoreForegroundOnStartup({ now: new Date(NOW), platformName: 'darwin' });
out.dateNow = {
  eff: G.effectiveForeground(fgView, new Date(NOW)),
  granted: G.foregroundGranted(fgView, new Date(NOW)),
  remaining: G.foregroundRemainingMs(fgView, new Date(NOW)),
  expired: G.effectiveForeground(fgView, new Date(NOW + 3600_000)),
  readGrantsFg: G.readGrants({ now: new Date(NOW), platformName: 'darwin' }).foreground,
  restore: { active: rDateNow.active, remainingMs: rDateNow.remainingMs, expiresAt: rDateNow.expiresAt, cleared: rDateNow.cleared },
};

// ── E3: 非 v2 文件(损坏/未知版本/无法读取)写回前备份;备份失败不写坏原文件 ──
const corruptText = '{"version":2, "apps": {broken';
unlinkIf(G.GRANTS_V1_BACKUP_FILE);
writeRaw(G.GRANTS_FILE, corruptText);
G.writeGrants({ version: 2, apps: {} }, { platformName: 'darwin', now: NOW });
out.invalidBackup = {
  backupExact: fs.existsSync(G.GRANTS_V1_BACKUP_FILE) && bytes(G.GRANTS_V1_BACKUP_FILE).toString('utf8') === corruptText,
  diskVersion: JSON.parse(bytes(G.GRANTS_FILE).toString('utf8')).version,
};
unlinkIf(G.GRANTS_V1_BACKUP_FILE);
const unknownText = JSON.stringify({ version: 9, apps: { 'com.apple.TextEdit': { name: 'T' } } });
writeRaw(G.GRANTS_FILE, unknownText);
G.writeGrants({ version: 2, apps: {} }, { platformName: 'darwin', now: NOW });
out.unknownBackup = {
  backupExact: bytes(G.GRANTS_V1_BACKUP_FILE).toString('utf8') === unknownText,
  diskVersion: JSON.parse(bytes(G.GRANTS_FILE).toString('utf8')).version,
  diskApps: Object.keys(JSON.parse(bytes(G.GRANTS_FILE).toString('utf8')).apps),
};
unlinkIf(G.GRANTS_V1_BACKUP_FILE);
writeRaw(G.GRANTS_FILE, JSON.stringify({ version: 2, apps: {} }));
G.writeGrants({ version: 2, apps: {} }, { platformName: 'darwin', now: NOW });
out.v2NoBackup = !fs.existsSync(G.GRANTS_V1_BACKUP_FILE);
writeRaw(G.GRANTS_FILE, corruptText);
fs.mkdirSync(G.GRANTS_V1_BACKUP_FILE);
let corruptBackupErr = null;
try { G.writeGrants({ version: 2, apps: {} }, { platformName: 'darwin' }); } catch (e) { corruptBackupErr = String(e.message || e); }
out.corruptBackupFail = {
  threw: corruptBackupErr !== null,
  originalIntact: bytes(G.GRANTS_FILE).toString('utf8') === corruptText,
  leftoverTmp: listing().filter((f) => f.endsWith('.tmp')),
};
fs.rmdirSync(G.GRANTS_V1_BACKUP_FILE);
if (POSIX) {
  unlinkIf(G.GRANTS_V1_BACKUP_FILE);
  writeRaw(G.GRANTS_FILE, '{"version":1}');
  fs.chmodSync(G.GRANTS_FILE, 0o000);
  let unreadableErr = null;
  try { G.writeGrants({ version: 2, apps: {} }, { platformName: 'darwin' }); } catch (e) { unreadableErr = String(e.message || e); }
  fs.chmodSync(G.GRANTS_FILE, 0o600);
  const intactUnreadable = fs.readFileSync(G.GRANTS_FILE, 'utf8') === '{"version":1}';
  out.unreadableBackup = {
    threw: unreadableErr !== null,
    originalIntact: intactUnreadable,
    noBackup: !fs.existsSync(G.GRANTS_V1_BACKUP_FILE),
  };
}

// ── E4: v2 含禁止项,读取/写回即剔除(无需先写回再剔除) ──
const mixedV2 = JSON.stringify({
  version: 2,
  screenScope: { granted: true, grantedAt: 's' },
  clipboard: { granted: false, grantedAt: null },
  browserProfile: { granted: false, grantedAt: null },
  foreground: { granted: false, grantedAt: null, expiresAt: null },
  apps: {
    'com.apple.TextEdit': { name: 'TextEdit', grantedAt: 't' },
    'com.apple.Terminal': { name: 'Terminal', grantedAt: 't' },
    'com.claudegui.desktop': { name: 'CC-GUI', grantedAt: 't' },
    'com.apple.Notes': { name: 'Notes', grantedAt: 't' },
  },
}, null, 2) + '\\n';
writeRaw(G.GRANTS_FILE, mixedV2);
unlinkIf(G.GRANTS_V1_BACKUP_FILE);
const mixedRead = G.readGrants({ now: NOW, platformName: 'darwin' });
const mixedEff = G.effectiveGrants(mixedRead, 'darwin');
const mixedEntries = G.effectiveAppEntries(mixedRead, 'darwin').map(([id]) => id);
const mixedNormalized = G.normalizeGrants(JSON.parse(mixedV2), 'darwin');
out.v2ForbiddenFiltered = {
  readApps: Object.keys(mixedRead.apps).sort(),
  effApps: Object.keys(mixedEff.apps).sort(),
  entries: mixedEntries.sort(),
  normalized: Object.keys(mixedNormalized.apps).sort(),
  expected: ['com.apple.Notes', 'com.apple.TextEdit'],
  pruneIds: G.pruneForbiddenGrants({ platformName: 'darwin' }).sort(),
  pruneIdsExpected: ['com.apple.Terminal', 'com.claudegui.desktop'],
  diskAppsAfterPrune: Object.keys(JSON.parse(bytes(G.GRANTS_FILE).toString('utf8')).apps).sort(),
  diskVersion: JSON.parse(bytes(G.GRANTS_FILE).toString('utf8')).version,
  noBackupOnPrune: !fs.existsSync(G.GRANTS_V1_BACKUP_FILE),
};
const wForbidden = G.writeGrants({
  version: 2,
  apps: {
    'com.apple.TextEdit': { name: 'TextEdit', grantedAt: 't' },
    'com.apple.Terminal': { name: 'Terminal', grantedAt: 't' },
    'com.claudegui.desktop': { name: 'CC-GUI', grantedAt: 't' },
  },
}, { platformName: 'darwin', now: NOW });
out.writeForbidden = Object.keys(wForbidden.apps).sort();

// ── F: state.json ──
unlinkIf(G.STATE_FILE);
const sDefault = G.readState();
G.writeState({ enabled: true });
const s1 = G.readState();
const sFile1 = JSON.parse(bytes(G.STATE_FILE).toString('utf8'));
const stateMode = POSIX ? mode(G.STATE_FILE) : null;
G.writeState({ enabled: true, thirdPartyLoad: false, migratedFrom: 'mcp-user-registration' });
const s2 = G.readState();
writeRaw(G.STATE_FILE, '{"enabled":"yes","thirdPartyLoad":0,"migratedFrom":"bogus"}');
const sInvalid = G.readState();
writeRaw(G.STATE_FILE, '{"enabled":true}');
const sPartial = G.readState();
writeRaw(G.STATE_FILE, 'not json at all');
const sCorrupt = G.readState();
G.writeState({ enabled: true, thirdPartyLoad: false, migratedFrom: 'mcp-user-registration' });
G.updateState({ thirdPartyLoad: true });
const sUpdated = G.readState();
out.state = {
  defaultValue: sDefault,
  afterEnabled: s1,
  fileKeys: Object.keys(sFile1),
  stateMode,
  full: s2,
  invalid: sInvalid,
  partial: sPartial,
  corrupt: sCorrupt,
  updated: sUpdated,
  exit0: G.migratedFromForRemoveExit(0),
  exit1: G.migratedFromForRemoveExit(1),
  exitNull: G.migratedFromForRemoveExit(null),
  exitUndef: G.migratedFromForRemoveExit(undefined),
  leftoverTmp: listing().filter((f) => f.endsWith('.tmp')),
};
process.stdout.write(JSON.stringify(out));
`;
  const r = spawnSync(process.execPath, ['--import', PRELOAD, '--input-type=module', '-e', SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, CU_TEST_HOME: base, R250_GRANTS: GRANTS_URL },
    timeout: 60_000,
  });
  let out = null;
  try { out = JSON.parse(String(r.stdout).trim().split('\n').pop() || 'null'); } catch { out = null; }
  child = { out, stdout: String(r.stdout), stderr: String(r.stderr) };
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

const out = child.out;
const diag = () => `stdout=${child.stdout.slice(0, 300)} stderr=${child.stderr.slice(0, 800)}`;

check('G01', '授权文件与状态文件都在假家目录下(零真实家目录)', () => {
  assert.ok(out, `子进程没有输出可解析 JSON:${diag()}`);
  assert.equal(out.underHome, true, '路径不在假家目录');
});

check('G02', 'v1 仅读内存迁移:保留应用与 screenScope、丢弃每应用 foreground、剔除禁止项、不写盘不建备份', () => {
  assert.ok(out, diag());
  assert.equal(out.readV1.version, 2);
  assert.deepEqual(out.readV1.screenScope, { granted: true, grantedAt: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(out.readV1.clipboard, { granted: false, grantedAt: null });
  assert.deepEqual(out.readV1.browserProfile, { granted: false, grantedAt: null });
  assert.deepEqual(out.readV1.foreground, { granted: false, grantedAt: null, expiresAt: null });
  assert.deepEqual(out.readV1.apps, ['com.apple.Notes', 'com.apple.TextEdit']);
  assert.deepEqual(out.readV1.textEdit, { name: 'TextEdit', grantedAt: '2026-01-02T00:00:00.000Z' });
  assert.equal(out.readV1.bytesUnchanged, true, '仅读取不应改写 v1 文件');
  assert.equal(out.readV1.listUnchanged, true, '仅读取不应新增文件');
  assert.equal(out.readV1.noBackup, true);
  assert.equal(out.readV1Stable, true);
  assert.deepEqual(out.pruneOnV1.sort(), ['com.apple.Terminal', 'com.claudegui.desktop']);
  assert.equal(out.pruneOnV1KeptDisk, true);
  assert.deepEqual(out.effective, { keys: ['com.apple.TextEdit'], screen: true, entries: ['com.apple.TextEdit'] });
});

check('G03', 'v1 首次写回:grants.v1.bak.json 逐字节等于原 v1;写 v2 字段/顺序正确,文件 0600 目录 0700,无 tmp 残留', () => {
  assert.ok(out, diag());
  assert.equal(out.firstWrite.backupBytesExact, true);
  assert.equal(out.firstWrite.diskVersion, 2);
  assert.deepEqual(out.firstWrite.keyOrder, ['version', 'allApps', 'screenScope', 'clipboard', 'browserProfile', 'disableBrowserTools', 'foreground', 'apps']);
  assert.deepEqual(out.firstWrite.clipboard, { granted: true, grantedAt: '2026-02-01T00:00:00.000Z' });
  assert.equal(out.firstWrite.screenScope.granted, true);
  assert.deepEqual(out.firstWrite.apps, ['com.apple.Notes', 'com.apple.TextEdit']);
  assert.equal(out.firstWrite.appForegroundGone, true);
  assert.equal(out.firstWrite.returnedClipboard, true);
  if (out.firstWrite.fileMode !== null) {
    assert.equal(out.firstWrite.fileMode, 0o600, 'grants.json 应 0600');
    assert.equal(out.firstWrite.dirMode, 0o700, '运行时目录应 0700');
    assert.equal(out.firstWrite.backupMode, 0o600, 'v1 备份应 0600');
  }
  assert.deepEqual(out.firstWrite.leftoverTmp, []);
  assert.equal(out.backupNotOverwritten, true, '已存在的 v1 备份被覆盖了');
  assert.equal(out.afterSecondWriteVersion, 2);
});

check('G04', 'v2 读规范化:保留键安全、超长 name 截断、每应用 foreground 丢弃、读时实算前台且不改盘', () => {
  assert.ok(out, diag());
  assert.equal(out.v2Read.version, 2);
  assert.equal(out.v2Read.protoOk, true);
  assert.deepEqual(out.v2Read.keys, ['com.apple.Notes', 'com.apple.TextEdit']);
  assert.equal(out.v2Read.notesNameLen, 200);
  assert.equal(out.v2Read.notesHasForeground, false);
  assert.equal(out.v2Read.expiresAtKept, true);
  assert.deepEqual(out.v2Read.foreground, {
    granted: true, grantedAt: '2026-06-01T00:00:00.000Z', expiresAt: '2026-06-01T01:00:00.000Z',
  });
  assert.equal(out.v2Read.grantedNow, true);
  assert.equal(out.v2Read.remainingNow, 3600_000);
  assert.deepEqual(out.v2Read.effectiveNow, { granted: true, expiresAt: '2026-06-01T01:00:00.000Z' });
  assert.deepEqual(out.v2Read.effectiveExpired, { granted: false, expiresAt: null });
  assert.deepEqual(out.v2Read.expiredView, { granted: false, grantedAt: null, expiresAt: null });
  assert.equal(out.v2Read.diskUnchanged, true);
  assert.deepEqual(out.writeNorm.keyOrder, ['version', 'allApps', 'screenScope', 'clipboard', 'browserProfile', 'disableBrowserTools', 'foreground', 'apps']);
  assert.deepEqual(out.writeNorm.foreground, { granted: false, grantedAt: null, expiresAt: null });
  assert.deepEqual(out.writeNorm.appKeys, ['com.apple.TextEdit']);
  assert.deepEqual(out.writeNorm.appEntry, { name: 'T', grantedAt: 't' });
  assert.deepEqual(out.writeNorm.returnedForeground, { granted: false, grantedAt: null, expiresAt: null });
});

check('G05', '到期恢复:已到期写回清零并备份原文件为 grants.bak.json,不碰 v1 备份,其他字段保留', () => {
  assert.ok(out, diag());
  assert.equal(out.expiredRestore.cleared, true);
  assert.equal(out.expiredRestore.active, false);
  assert.equal(out.expiredRestore.expiresAt, null);
  assert.equal(out.expiredRestore.remainingMs, 0);
  assert.ok(out.expiredRestore.backupPath && out.expiredRestore.backupPath.endsWith('grants.bak.json'));
  assert.equal(out.expiredRestore.backupExact, true);
  assert.equal(out.expiredRestore.v1BackupUntouched, true);
  assert.deepEqual(out.expiredRestore.diskForeground, { granted: false, grantedAt: null, expiresAt: null });
  assert.equal(out.expiredRestore.diskClipboard, true);
  assert.equal(out.expiredRestore.diskScreen, true);
  assert.deepEqual(out.expiredRestore.diskApps, ['com.apple.TextEdit']);
  assert.deepEqual(out.expiredRestore.grantsForeground, { granted: false, grantedAt: null, expiresAt: null });
  if (out.expiredRestore.backupMode !== null) assert.equal(out.expiredRestore.backupMode, 0o600);
});

check('G06', '到期恢复:expiresAt 无法解析或 null 也清零并备份', () => {
  assert.ok(out, diag());
  assert.equal(out.badRestore.cleared, true);
  assert.equal(out.badRestore.active, false);
  assert.equal(out.badRestore.backupExact, true);
  assert.deepEqual(out.badRestore.diskForeground, { granted: false, grantedAt: null, expiresAt: null });
  assert.equal(out.badRestore.v1BackupUntouched, true);
  assert.equal(out.nullExpRestore.cleared, true);
  assert.equal(out.nullExpRestore.backupExact, true);
  assert.deepEqual(out.nullExpRestore.diskForeground, { granted: false, grantedAt: null, expiresAt: null });
});

check('G07', '到期恢复:未到期保留原 expiresAt 不延长、不写盘不重备;重复启动剩余时间递减', () => {
  assert.ok(out, diag());
  assert.equal(out.futureRestore.cleared1, false);
  assert.equal(out.futureRestore.active1, true);
  assert.equal(out.futureRestore.remaining1, 30 * 60_000);
  assert.equal(out.futureRestore.backupPath1, null);
  assert.equal(out.futureRestore.cleared2, false);
  assert.equal(out.futureRestore.active2, true);
  assert.equal(out.futureRestore.expiresAt2, out.futureRestore.expiresAt1);
  assert.equal(out.futureRestore.remaining2, 25 * 60_000);
  assert.equal(out.futureRestore.diskUnchanged, true);
  assert.equal(out.futureRestore.backupNotRewritten, true);
  assert.equal(out.futureRestore.v1BackupUntouched, true);
  assert.equal(out.futureRestore.grantsForeground.granted, true);
  assert.equal(out.falseRestore.cleared, false);
  assert.equal(out.falseRestore.active, false);
  assert.equal(out.falseRestore.expiresAt, null);
  assert.equal(out.falseRestore.backupPath, null);
  assert.equal(out.falseRestore.diskUnchanged, true);
  assert.equal(out.v1Restore.cleared, false);
  assert.equal(out.v1Restore.active, false);
  assert.deepEqual(out.v1Restore.apps, ['com.apple.Notes', 'com.apple.TextEdit']);
  assert.equal(out.v1Restore.diskUnchanged, true);
  assert.equal(out.v1Restore.v1BackupUntouched, true);
});

check('G08', '备份失败不写坏原文件(备份路径不是普通文件时中止写回,原文件字节不变)', () => {
  assert.ok(out, diag());
  assert.equal(out.backupFail.threw, true, '备份失败时必须抛错中止');
  assert.equal(out.backupFail.originalIntact, true, '备份失败后原 grants.json 被改坏');
  assert.equal(out.backupFail.isDirectory, true);
  assert.deepEqual(out.backupFail.leftoverTmp, []);
});

check('G09', 'state.json:默认 thirdPartyLoad=true,读写规范化、0600 权限,legacy 迁移辅助只认退出码 0', () => {
  assert.ok(out, diag());
  assert.deepEqual(out.state.defaultValue, { enabled: false, thirdPartyLoad: true, migratedFrom: null });
  assert.deepEqual(out.state.afterEnabled, { enabled: true, thirdPartyLoad: true, migratedFrom: null });
  assert.deepEqual(out.state.fileKeys, ['enabled', 'thirdPartyLoad', 'migratedFrom']);
  if (out.state.stateMode !== null) assert.equal(out.state.stateMode, 0o600);
  assert.deepEqual(out.state.full, { enabled: true, thirdPartyLoad: false, migratedFrom: 'mcp-user-registration' });
  assert.deepEqual(out.state.invalid, { enabled: false, thirdPartyLoad: true, migratedFrom: null });
  assert.deepEqual(out.state.partial, { enabled: true, thirdPartyLoad: true, migratedFrom: null });
  assert.deepEqual(out.state.corrupt, { enabled: false, thirdPartyLoad: true, migratedFrom: null });
  assert.deepEqual(out.state.updated, { enabled: true, thirdPartyLoad: true, migratedFrom: 'mcp-user-registration' });
  assert.equal(out.state.exit0, 'mcp-user-registration');
  assert.equal(out.state.exit1, null);
  assert.equal(out.state.exitNull, null);
  assert.equal(out.state.exitUndef, null);
  assert.deepEqual(out.state.leftoverTmp, []);
});

const FUTURE_ISO = new Date(Date.parse('2026-06-01T00:00:00.000Z') + 30 * 60_000).toISOString();

check('G10', '前台 now 校验:非法 now 按未开启 fail-closed 且不抛错不写盘;Date 可用', () => {
  assert.ok(out, diag());
  assert.equal(out.nowValidation.length, 9);
  for (const r of out.nowValidation) {
    assert.deepEqual(r.eff, { granted: false, expiresAt: null });
    assert.equal(r.granted, false);
    assert.equal(r.remaining, 0);
  }
  assert.equal(out.badNowRestore.threw, false, '非法 now 不应抛错');
  assert.equal(out.badNowRestore.active, false);
  assert.equal(out.badNowRestore.cleared, false, '非法 now 不应被当作已到期去写盘清理');
  assert.equal(out.badNowRestore.remainingMs, 0);
  assert.equal(out.badNowRestore.expiresAt, null);
  assert.equal(out.badNowRestore.backupPath, null);
  assert.deepEqual(out.badNowRestore.grantsForeground, { granted: false, grantedAt: null, expiresAt: null });
  assert.equal(out.badNowRestore.diskUnchanged, true, '非法 now 不应改写磁盘授权');
  assert.equal(out.badNowRestore.noBackup, true, '非法 now 不应产生 grants.bak.json');
  assert.deepEqual(out.dateNow.eff, { granted: true, expiresAt: FUTURE_ISO });
  assert.equal(out.dateNow.granted, true);
  assert.equal(out.dateNow.remaining, 30 * 60_000);
  assert.deepEqual(out.dateNow.expired, { granted: false, expiresAt: null });
  assert.equal(out.dateNow.readGrantsFg.granted, true);
  assert.equal(out.dateNow.readGrantsFg.expiresAt, FUTURE_ISO);
  assert.equal(out.dateNow.restore.active, true);
  assert.equal(out.dateNow.restore.cleared, false);
  assert.equal(out.dateNow.restore.remainingMs, 30 * 60_000);
  assert.equal(out.dateNow.restore.expiresAt, FUTURE_ISO);
});

check('G11', '非 v2 文件(损坏/未知版本/无法读取)写回前逐字节备份;已是 v2 或不存不备份;备份失败不写坏原文件', () => {
  assert.ok(out, diag());
  assert.equal(out.invalidBackup.backupExact, true, '损坏文件写回前应逐字节备份');
  assert.equal(out.invalidBackup.diskVersion, 2);
  assert.equal(out.unknownBackup.backupExact, true, '未知版本文件写回前应逐字节备份');
  assert.equal(out.unknownBackup.diskVersion, 2);
  assert.deepEqual(out.unknownBackup.diskApps, []);
  assert.equal(out.v2NoBackup, true, '已是 v2 时不应建 v1 备份');
  assert.equal(out.corruptBackupFail.threw, true);
  assert.equal(out.corruptBackupFail.originalIntact, true);
  assert.deepEqual(out.corruptBackupFail.leftoverTmp, []);
  if (out.unreadableBackup) {
    assert.equal(out.unreadableBackup.threw, true, '无法读取的 grants.json 写回前应抛错中止');
    assert.equal(out.unreadableBackup.originalIntact, true);
    assert.equal(out.unreadableBackup.noBackup, true);
  }
});

check('G12', 'v2 含禁止项:读取/规范化/有效授权/写回即剔除;prune 返回被剔除 id 并清理磁盘', () => {
  assert.ok(out, diag());
  assert.deepEqual(out.v2ForbiddenFiltered.readApps, out.v2ForbiddenFiltered.expected);
  assert.deepEqual(out.v2ForbiddenFiltered.effApps, out.v2ForbiddenFiltered.expected);
  assert.deepEqual(out.v2ForbiddenFiltered.entries, out.v2ForbiddenFiltered.expected);
  assert.deepEqual(out.v2ForbiddenFiltered.normalized, out.v2ForbiddenFiltered.expected);
  assert.deepEqual(out.v2ForbiddenFiltered.pruneIds, out.v2ForbiddenFiltered.pruneIdsExpected);
  assert.deepEqual(out.v2ForbiddenFiltered.diskAppsAfterPrune, out.v2ForbiddenFiltered.expected);
  assert.equal(out.v2ForbiddenFiltered.diskVersion, 2);
  assert.equal(out.v2ForbiddenFiltered.noBackupOnPrune, true);
  assert.deepEqual(out.writeForbidden, ['com.apple.TextEdit']);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
