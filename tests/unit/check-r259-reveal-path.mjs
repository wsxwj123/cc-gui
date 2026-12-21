#!/usr/bin/env node
// r259 (R249-12) 锁定测试:
// 1. 新增 server/utils/reveal-path.js,导出 buildRevealSpec(targetPath, opts) 与 revealInFileManager(targetPath, opts):
//    - win32: path.win32.resolve 统一反斜杠;拒绝含双引号或控制字符路径;
//      盘符根(如 C:\)或 openDirOnly 直接 explorer [target] 不带 /select;
//      其余剥离末尾反斜杠后用 ['/select,"<target>"'] + windowsVerbatimArguments: true;
//      explorer 非零退出码在 win32 下不抛错。
//    - darwin: open ['-R', target](openDirOnly 时 [target])。
//    - linux: xdg-open [isDir || openDirOnly ? target : dirname(target)]。
// 2. 5 处路由(worktree.js / sessions.js / session-history.js / image.js / settings.js)统一改调 revealInFileManager。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const mod = await import('../../server/utils/reveal-path.js');

assert.equal(typeof mod.buildRevealSpec, 'function', 'R249-12: 须导出 buildRevealSpec');
assert.equal(typeof mod.revealInFileManager, 'function', 'R249-12: 须导出 revealInFileManager');

// ── 1. Windows 各种路径形态 ────────────────────────────────────────────────────
{
  // 带空格、逗号、中文、正斜杠混合
  const s1 = mod.buildRevealSpec('C:/Users/张三/my dir/a,b.txt', { platform: 'win32' });
  assert.equal(s1.cmd, 'explorer');
  assert.deepEqual(s1.args, ['/select,"C:\\Users\\张三\\my dir\\a,b.txt"']);
  assert.equal(s1.execOpts?.windowsVerbatimArguments, true);

  // 目录尾斜杠剥离
  const s2 = mod.buildRevealSpec('D:\\work\\my,repo\\', { isDir: true, platform: 'win32' });
  assert.equal(s2.cmd, 'explorer');
  assert.deepEqual(s2.args, ['/select,"D:\\work\\my,repo"']);
  assert.equal(s2.execOpts?.windowsVerbatimArguments, true);

  // 盘符根目录不能 /select
  const s3 = mod.buildRevealSpec('C:\\', { isDir: true, platform: 'win32' });
  assert.equal(s3.cmd, 'explorer');
  assert.deepEqual(s3.args, ['C:\\']);
  assert.ok(!s3.args[0].startsWith('/select'), '盘符根不带 /select');

  // openDirOnly 模式直接打开目录
  const s4 = mod.buildRevealSpec('C:\\Users\\demo\\.claude', { openDirOnly: true, platform: 'win32' });
  assert.equal(s4.cmd, 'explorer');
  assert.deepEqual(s4.args, ['C:\\Users\\demo\\.claude']);

  // 非法字符拒接(双引号、换行、NUL)
  for (const bad of ['C:\\a"b\\c.txt', 'C:\\a\nb', 'C:\\a\0b', '']) {
    assert.throws(() => mod.buildRevealSpec(bad, { platform: 'win32' }), /invalid|非法|路径/i, `应拒接非法路径: ${JSON.stringify(bad)}`);
  }
}

// ── 2. macOS 与 Linux ──────────────────────────────────────────────────────────
{
  const m1 = mod.buildRevealSpec('/Users/test/a b.txt', { platform: 'darwin' });
  assert.equal(m1.cmd, 'open');
  assert.deepEqual(m1.args, ['-R', '/Users/test/a b.txt']);

  const m2 = mod.buildRevealSpec('/Users/test/dir', { openDirOnly: true, platform: 'darwin' });
  assert.equal(m2.cmd, 'open');
  assert.deepEqual(m2.args, ['/Users/test/dir']);

  const l1 = mod.buildRevealSpec('/home/u/dir/file.txt', { isDir: false, platform: 'linux' });
  assert.equal(l1.cmd, 'xdg-open');
  assert.deepEqual(l1.args, ['/home/u/dir']);

  const l2 = mod.buildRevealSpec('/home/u/dir', { isDir: true, platform: 'linux' });
  assert.equal(l2.cmd, 'xdg-open');
  assert.deepEqual(l2.args, ['/home/u/dir']);
}

// ── 3. revealInFileManager 吞掉 win32 explorer 非零退出码、非 win32 透传异常 ────
{
  const calls = [];
  await mod.revealInFileManager('C:\\Users\\a,b\\f.txt', {
    platform: 'win32',
    execImpl: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      throw Object.assign(new Error('exit 1'), { code: 1 });
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'explorer');
  assert.equal(calls[0].opts?.windowsVerbatimArguments, true);

  await assert.rejects(
    mod.revealInFileManager('/tmp/a.txt', {
      platform: 'darwin',
      execImpl: async () => { throw new Error('open failed'); },
    }),
    /open failed/,
    '非 win32 异常须向上抛',
  );
}

// ── 4. 5 处路由统一改调 revealInFileManager,不再手写 /select, ──────────────────
for (const rel of [
  'server/routes/worktree.js',
  'server/routes/sessions.js',
  'server/routes/session-history.js',
  'server/routes/image.js',
  'server/routes/settings.js',
]) {
  const src = readFileSync(join(REPO, rel), 'utf8');
  assert.ok(src.includes('revealInFileManager'), `${rel} 须改调 revealInFileManager`);
  assert.ok(!src.includes("'/select,'"), `${rel} 不得保留旧手写 '/select,'`);
  assert.ok(!src.includes('`/select,'), `${rel} 不得保留旧手写 \`/select,\``);
}

console.log('check-r259-reveal-path: PASS');
