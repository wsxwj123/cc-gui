import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(__dirname, '..', '..', '..');
const SERVER_ENTRY = path.join(WORKTREE, 'server', 'index.js');
const PROTECTED_PORTS = new Set([6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799]);
const PORT_MIN = 6850;
const PORT_MAX = 6859;

const allocated = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newUuid = () => crypto.randomUUID();
const encodeProjectHash = (p) => fs.realpathSync(p).replace(/[^a-zA-Z0-9-]/g, '-');

async function findFreePort() {
  for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
    if (PROTECTED_PORTS.has(p) || allocated.has(p)) continue;
    const ok = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) { allocated.add(p); return p; }
  }
  throw new Error(`端口段 ${PORT_MIN}-${PORT_MAX} 无可用空闲端口`);
}

describe('r369 Write 覆写已有文件真实增删 Diff（P1-DIFF-WRITE-01）', () => {
  let runDir;
  let home;
  let wsDir;
  let projectHash;
  let projDir;
  let child;
  let logFd;
  let base;
  const ports = [];

  before(async () => {
    const baseTmp = fs.existsSync('/private/var/tmp') ? '/private/var/tmp' : fs.realpathSync(os.tmpdir());
    runDir = fs.realpathSync(fs.mkdtempSync(path.join(baseTmp, 'cgui-r369-')));
    home = path.join(runDir, 'home');
    const tmpDir = path.join(runDir, 'tmp');
    wsDir = path.join(home, 'workspaces', 'demo-repo');
    fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude', 'file-history'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    wsDir = fs.realpathSync(wsDir);

    projectHash = encodeProjectHash(wsDir);
    projDir = path.join(home, '.claude', 'projects', projectHash);
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, '.cgui-meta.json'), `${JSON.stringify({ cwd: wsDir, addedAt: Date.now() })}\n`);
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-sonnet-4-6', env: {} }));
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: {} }));

    const port = await findFreePort();
    const oaPort = await findFreePort();
    const anPort = await findFreePort();
    const gmPort = await findFreePort();
    ports.push(port, oaPort, anPort, gmPort);

    const logPath = path.join(runDir, `server-${port}.log`);
    logFd = fs.openSync(logPath, 'a');
    const env = { ...process.env };
    for (const k of Object.keys(env)) {
      if (/^(anthropic_|claude_code_|claude_config_dir|http_proxy|https_proxy|all_proxy|no_proxy|cgui_|ccgui_|openai_proxy_port|anthropic_proxy_port|gemini_proxy_port|host|port)/i.test(k)) {
        delete env[k];
      }
    }
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      CU_TEST_HOME: home,
      TMPDIR: tmpDir,
      TEMP: tmpDir,
      TMP: tmpDir,
      PORT: String(port),
      HOST: '127.0.0.1',
      OPENAI_PROXY_PORT: String(oaPort),
      ANTHROPIC_PROXY_PORT: String(anPort),
      CGUI_GEMINI_PROXY_PORT: String(gmPort),
      CGUI_DISABLE_FILE_WATCHER: '1',
      CGUI_OPEN_BROWSER: '0',
      CGUI_NO_OPEN: '1',
      DISABLE_AUTOUPDATER: '1',
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1',
    });

    child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: WORKTREE,
      env,
      stdio: ['ignore', logFd, logFd],
      detached: process.platform !== 'win32',
    });
    base = `http://127.0.0.1:${port}`;

    const deadline = Date.now() + 20_000;
    let ready = false;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) { ready = true; break; }
      } catch {}
      await sleep(100);
    }
    assert.ok(ready, '隔离后端必须在 20s 内就绪');
  });

  after(async () => {
    if (child && child.exitCode === null) {
      if (process.platform !== 'win32') { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }
      try { child.kill('SIGTERM'); } catch {}
      const end = Date.now() + 4000;
      while (child.exitCode === null && Date.now() < end) await sleep(50);
      if (child.exitCode === null) {
        if (process.platform !== 'win32') { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
        try { child.kill('SIGKILL'); } catch {}
      }
    }
    try { fs.closeSync(logFd); } catch {}
    for (const p of ports) allocated.delete(p);
    try { fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  });

  function writeJsonl(sid, records) {
    fs.writeFileSync(
      path.join(projDir, `${sid}.jsonl`),
      `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );
  }

  async function fetchChanges(sid) {
    const r = await fetch(`${base}/api/sessions/${encodeURIComponent(sid)}/file-changes?projectHash=${encodeURIComponent(projectHash)}`);
    assert.equal(r.status, 200);
    return r.json();
  }

  test('T01 [新行为] Write 覆写已有文件携带 toolUseResult.originalFile 时必须算出真实增删 Diff', async () => {
    const sid = newUuid();
    const fileA = path.join(wsDir, 'config.js');
    const oldContent = 'const mode = "legacy";\nconst retries = 1;\nexport { mode, retries };\n';
    const newContent = 'const mode = "modern";\nconst retries = 3;\nconst timeout = 5000;\nexport { mode, retries, timeout };\n';
    const u1 = newUuid();
    const a1 = newUuid();
    const tr1 = newUuid();

    writeJsonl(sid, [
      { type: 'user', uuid: u1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:00:00.000Z', message: { role: 'user', content: '更新 config.js' } },
      {
        type: 'assistant', uuid: a1, parentUuid: u1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:00:02.000Z',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_write_1', name: 'Write', input: { file_path: fileA, content: newContent } }] },
      },
      {
        type: 'user', uuid: tr1, parentUuid: a1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:00:03.000Z',
        toolUseResult: { type: 'update', filePath: fileA, content: newContent, originalFile: oldContent },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_write_1', content: 'File updated' }] },
      },
    ]);

    const changes = await fetchChanges(sid);
    assert.equal(changes.length, 1);
    const ch = changes[0];
    assert.equal(ch.type, 'write');
    assert.equal(ch.isNewFile, false);
    assert.ok(ch.deletions >= 3, `应包含被删旧行统计，实际 deletions=${ch.deletions}, diff=\n${ch.diff}`);
    assert.ok(ch.additions >= 4, `应包含新增行统计，实际 additions=${ch.additions}`);
    assert.match(ch.diff, /^-const mode = "legacy";$/m);
    assert.match(ch.diff, /^\+const mode = "modern";$/m);
    assert.ok(ch.diff.includes('const timeout = 5000;'));
  });

  test('T02 [新行为] Write 覆写无 originalFile 时回查原生 file-history-snapshot 备份文件算出真实增删 Diff，并拒绝文件与目录软链备份', async () => {
    const sid = newUuid();
    const fileB = path.join(wsDir, 'notes.txt');
    const fileEvil = path.join(wsDir, 'symlink-target.txt');
    const secretFile = path.join(runDir, 'secret-outside.txt');
    fs.writeFileSync(secretFile, 'TOP_SECRET_SHOULD_NOT_LEAK\n', 'utf8');

    const fhDir = path.join(home, '.claude', 'file-history', sid);
    fs.mkdirSync(fhDir, { recursive: true });
    const backupName = '0123456789abcdef@v1';
    const evilBackupName = 'fedcba9876543210@v1';
    fs.writeFileSync(path.join(fhDir, backupName), 'line-old-1\nkeep-line\nline-old-3\n', 'utf8');

    let fileSymlinkCreated = false;
    const evilBackupPath = path.join(fhDir, evilBackupName);
    try {
      fs.symlinkSync(secretFile, evilBackupPath);
      assert.ok(fs.lstatSync(evilBackupPath).isSymbolicLink(), '文件软链夹具应为符号链接');
      fileSymlinkCreated = true;
    } catch (err) {
      // Windows 非管理员 / 未开启开发者模式默认无文件级符号链接权限，跳过文件软链子断言，由下方目录 junction 断言继续覆盖门禁
      if (!(process.platform === 'win32' && err?.code === 'EPERM')) {
        throw err;
      }
    }

    const u1 = newUuid();
    const a1 = newUuid();
    const tr1 = newUuid();
    const trackedFileBackups = {
      'notes.txt': { backupFileName: backupName, version: 1, realParentDir: wsDir },
    };
    const records = [
      {
        type: 'file-history-snapshot',
        messageId: u1,
        snapshot: {
          messageId: u1,
          trackedFileBackups,
        },
      },
      { type: 'user', uuid: u1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:01:00.000Z', message: { role: 'user', content: '改写两个文件' } },
      {
        type: 'assistant', uuid: a1, parentUuid: u1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:01:02.000Z',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_w_snap', name: 'Write', input: { file_path: fileB, content: 'line-new-1\nkeep-line\nline-new-3\n' } }] },
      },
      {
        type: 'user', uuid: tr1, parentUuid: a1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:01:03.000Z',
        toolUseResult: { type: 'update', filePath: fileB, originalFile: null },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_w_snap', content: 'Updated' }] },
      },
    ];

    if (fileSymlinkCreated) {
      const a2 = newUuid();
      const tr2 = newUuid();
      trackedFileBackups['symlink-target.txt'] = { backupFileName: evilBackupName, version: 1, realParentDir: wsDir };
      records.push(
        {
          type: 'assistant', uuid: a2, parentUuid: tr1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:01:04.000Z',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_w_evil', name: 'Write', input: { file_path: fileEvil, content: 'safe-new\n' } }] },
        },
        {
          type: 'user', uuid: tr2, parentUuid: a2, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:01:05.000Z',
          toolUseResult: { type: 'update', filePath: fileEvil, originalFile: null },
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_w_evil', content: 'Updated' }] },
        },
      );
    }

    writeJsonl(sid, records);

    const changes = await fetchChanges(sid);
    assert.equal(changes.length, fileSymlinkCreated ? 2 : 1);
    const snapChange = changes.find((c) => c.file === fileB);
    assert.ok(snapChange, '应找到 notes.txt 变更');
    assert.equal(snapChange.deletions, 2, `备份回查应算出 2 行删除，实际 ${snapChange.deletions}, diff=\n${snapChange.diff}`);
    assert.equal(snapChange.additions, 2, `备份回查应算出 2 行新增，实际 ${snapChange.additions}`);
    assert.match(snapChange.diff, /^-line-old-1$/m);
    assert.match(snapChange.diff, /^\+line-new-1$/m);
    assert.match(snapChange.diff, /^ keep-line$/m);

    if (fileSymlinkCreated) {
      const evilChange = changes.find((c) => c.file === fileEvil);
      assert.ok(evilChange, '应找到 symlink-target.txt 变更');
      assert.doesNotMatch(evilChange.diff, /TOP_SECRET_SHOULD_NOT_LEAK/, '严禁读取软链备份泄露外部文件内容');
      assert.equal(evilChange.deletions, 0, `文件软链拒读后应退回全绿新增 diff（deletions=0），实际 ${evilChange.deletions}, diff=\n${evilChange.diff}`);
      assert.match(evilChange.diff, /^\+safe-new$/m);
      assert.doesNotMatch(evilChange.diff, /^-(?!--)/m, `文件软链拒读后 diff 不应包含删除行，实际 diff=\n${evilChange.diff}`);
    }

    // 目录级软链 / Windows junction 指向外部备份目录的拒读断言（Windows 非管理员真机同样可执行）
    const linkedSid = newUuid();
    const fileDirLinked = path.join(wsDir, 'dir-symlink-target.txt');
    const externalDir = path.join(runDir, 'external-history-dir');
    fs.mkdirSync(externalDir, { recursive: true });
    const dirBackupName = '1122334455667788@v1';
    fs.writeFileSync(path.join(externalDir, dirBackupName), 'DIR_SYMLINK_SECRET_SHOULD_NOT_LEAK\n', 'utf8');

    const linkedSessionHistoryDir = path.join(home, '.claude', 'file-history', linkedSid);
    fs.symlinkSync(externalDir, linkedSessionHistoryDir, process.platform === 'win32' ? 'junction' : 'dir');
    assert.ok(fs.lstatSync(linkedSessionHistoryDir).isSymbolicLink(), '目录软链/junction 夹具应为符号链接');
    assert.equal(
      fs.readFileSync(path.join(linkedSessionHistoryDir, dirBackupName), 'utf8'),
      'DIR_SYMLINK_SECRET_SHOULD_NOT_LEAK\n',
      '目录软链/junction 在文件系统层应指向外部秘密备份文件',
    );

    const du1 = newUuid();
    const da1 = newUuid();
    const dtr1 = newUuid();
    writeJsonl(linkedSid, [
      {
        type: 'file-history-snapshot',
        messageId: du1,
        snapshot: {
          messageId: du1,
          trackedFileBackups: {
            'dir-symlink-target.txt': { backupFileName: dirBackupName, version: 1, realParentDir: wsDir },
          },
        },
      },
      { type: 'user', uuid: du1, sessionId: linkedSid, cwd: wsDir, timestamp: '2026-12-30T10:01:10.000Z', message: { role: 'user', content: '改写目录软链备份对应的文件' } },
      {
        type: 'assistant', uuid: da1, parentUuid: du1, sessionId: linkedSid, cwd: wsDir, timestamp: '2026-12-30T10:01:12.000Z',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_w_dir_evil', name: 'Write', input: { file_path: fileDirLinked, content: 'safe-dir-line-1\nsafe-dir-line-2' } }] },
      },
      {
        type: 'user', uuid: dtr1, parentUuid: da1, sessionId: linkedSid, cwd: wsDir, timestamp: '2026-12-30T10:01:13.000Z',
        toolUseResult: { type: 'update', filePath: fileDirLinked, originalFile: null },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_w_dir_evil', content: 'Updated' }] },
      },
    ]);

    const dirChanges = await fetchChanges(linkedSid);
    assert.equal(dirChanges.length, 1);
    const dirEvilChange = dirChanges[0];
    assert.equal(dirEvilChange.file, fileDirLinked);
    assert.equal(dirEvilChange.type, 'write');
    assert.doesNotMatch(dirEvilChange.diff, /DIR_SYMLINK_SECRET_SHOULD_NOT_LEAK/, '严禁沿目录软链/junction 读取外部备份目录泄露文件内容');
    assert.equal(dirEvilChange.deletions, 0, `目录软链/junction 拒读后应退回全绿新增 diff（deletions=0），实际 ${dirEvilChange.deletions}, diff=\n${dirEvilChange.diff}`);
    assert.equal(dirEvilChange.additions, 2, `目录软链/junction 拒读后应退回全绿新增 diff（additions=2），实际 ${dirEvilChange.additions}, diff=\n${dirEvilChange.diff}`);
    assert.match(dirEvilChange.diff, /^\+safe-dir-line-1$/m);
    assert.match(dirEvilChange.diff, /^\+safe-dir-line-2$/m);
    assert.doesNotMatch(dirEvilChange.diff, /^-(?!--)/m, `目录软链/junction 拒读后 diff 不应包含删除行，实际 diff=\n${dirEvilChange.diff}`);
  });

  test('T03 [新行为] 同会话连续两次 Write 同文件且第二次无 originalFile 与备份时，对比上次 Write 内容算出真实增删 Diff', async () => {
    const sid = newUuid();
    const fileC = path.join(wsDir, 'iter.txt');
    const u1 = newUuid();
    const a1 = newUuid();
    const tr1 = newUuid();
    const a2 = newUuid();
    const tr2 = newUuid();

    writeJsonl(sid, [
      { type: 'user', uuid: u1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:02:00.000Z', message: { role: 'user', content: '分两次写 iter.txt' } },
      {
        type: 'assistant', uuid: a1, parentUuid: u1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:02:02.000Z',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_w1', name: 'Write', input: { file_path: fileC, content: 'alpha\nbeta\ngamma' } }] },
      },
      {
        type: 'user', uuid: tr1, parentUuid: a1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:02:03.000Z',
        toolUseResult: { type: 'create', filePath: fileC },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_w1', content: 'Created' }] },
      },
      {
        type: 'assistant', uuid: a2, parentUuid: tr1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:02:04.000Z',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_w2', name: 'Write', input: { file_path: fileC, content: 'alpha\nBETA_V2\ngamma' } }] },
      },
      {
        type: 'user', uuid: tr2, parentUuid: a2, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:02:05.000Z',
        toolUseResult: { type: 'update', filePath: fileC, originalFile: null },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_w2', content: 'Updated' }] },
      },
    ]);

    const changes = await fetchChanges(sid);
    assert.equal(changes.length, 2);
    assert.equal(changes[0].isNewFile, true);
    assert.equal(changes[0].deletions, 0);
    assert.equal(changes[0].additions, 3);

    assert.equal(changes[1].isNewFile, false);
    assert.equal(changes[1].deletions, 1, `第二次 Write 应仅删除 1 行 beta，实际 ${changes[1].deletions}`);
    assert.equal(changes[1].additions, 1, `第二次 Write 应仅新增 1 行 BETA_V2，实际 ${changes[1].additions}`);
    assert.match(changes[1].diff, /^-beta$/m);
    assert.match(changes[1].diff, /^\+BETA_V2$/m);
  });

  test('T04 [相邻回归] Write 新建文件保持全绿新增与 isNewFile=true，Edit 增删行为不变', async () => {
    const sid = newUuid();
    const newFile = path.join(wsDir, 'brand-new.js');
    const editFile = path.join(wsDir, 'edited.js');
    const u1 = newUuid();
    const a1 = newUuid();
    const tr1 = newUuid();

    writeJsonl(sid, [
      { type: 'user', uuid: u1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:03:00.000Z', message: { role: 'user', content: '新建与编辑' } },
      {
        type: 'assistant', uuid: a1, parentUuid: u1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:03:02.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_new', name: 'Write', input: { file_path: newFile, content: 'export const x = 1;\nexport const y = 2;' } },
            { type: 'tool_use', id: 'tu_ed', name: 'Edit', input: { file_path: editFile, old_string: 'const a = 1;', new_string: 'const a = 2;' } },
          ],
        },
      },
      {
        type: 'user', uuid: tr1, parentUuid: a1, sessionId: sid, cwd: wsDir, timestamp: '2026-12-30T10:03:03.000Z',
        toolUseResult: { type: 'create', filePath: newFile },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_new', content: 'Created' }] },
      },
    ]);

    const changes = await fetchChanges(sid);
    assert.equal(changes.length, 2);
    const w = changes.find((c) => c.type === 'write');
    assert.equal(w.isNewFile, true);
    assert.equal(w.additions, 2);
    assert.equal(w.deletions, 0);
    assert.match(w.diff, /^\+export const x = 1;$/m);

    const e = changes.find((c) => c.type === 'edit');
    assert.equal(e.additions, 1);
    assert.equal(e.deletions, 1);
    assert.match(e.diff, /^-const a = 1;$/m);
    assert.match(e.diff, /^\+const a = 2;$/m);
  });
});
