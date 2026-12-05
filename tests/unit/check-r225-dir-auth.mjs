#!/usr/bin/env node
// r225 安全修复三:「授权此目录」授权的目录要规范、要看得见、不能是根目录或家目录(server/utils/permission-rules.js resolveDirAuthTarget)。
// 断言对外可观察的结果:要授权的目录、是否拒绝整体授权。软链接用真实临时目录;Windows 盘根按 path.win32 测。
// node tests/unit/check-r225-dir-auth.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { resolveDirAuthTarget: R, isRootHomeOrAncestor } = await import(join(root, 'server/utils/permission-rules.js'));
const T = realpathSync(mkdtempSync(join(tmpdir(), 'cgui-r225-da-')));
const WORK = join(T, 'work'); const HOME = join(T, 'home'); const REAL = join(T, 'real');
for (const d of [WORK, HOME, REAL, join(WORK, 'exist')]) mkdirSync(d, { recursive: true });
symlinkSync(REAL, join(T, 'link')); symlinkSync('/', join(T, 'rootlink')); symlinkSync(HOME, join(T, 'homelink'));
let failed = 0;
const check = (name, fn) => { try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}\n      ${String(e.message).split('\n')[0]}`); } };
const W = (blockedPath, extra = {}) => R({ blockedPath, toolName: 'Write', cwd: WORK, home: HOME, ...extra });

check('相对路径按会话工作目录解析;写文件类工具取所在目录(不存在的那几级照接)', () => {
  assert.deepEqual(W('sub/a.txt'), { dirs: [join(WORK, 'sub')], refused: false });
  assert.deepEqual(W('noext'), { dirs: [WORK], refused: false }, '写文件类工具不按扩展名猜,一律取所在目录');
});
check('带 .. 的路径先规范化', () => {
  assert.deepEqual(W(join(WORK, '..', 'out', 'a.txt')), { dirs: [join(T, 'out')], refused: false });
  assert.deepEqual(W('../../a.txt'), { dirs: [dirname(T)], refused: true }, '临时目录的上一级是家目录(T/home)的上级,拒绝');
});
check('软链接解开成真实路径;指向根目录或家目录的软链接同样拒绝', () => {
  assert.deepEqual(W(join(T, 'link', 'a.txt')), { dirs: [REAL], refused: false });
  assert.equal(W(join(T, 'rootlink', 'a.txt')).refused, true);
  assert.equal(W(join(T, 'homelink', 'a.txt')).refused, true);
});
check('文件在 / 下、在家目录下:拒绝整体授权', () => {
  assert.deepEqual(W('/a.txt'), { dirs: ['/'], refused: true });
  assert.deepEqual(W(join(HOME, 'a.txt')), { dirs: [HOME], refused: true });
  assert.equal(W(join(HOME, 'sub', 'a.txt')).refused, false, '家目录下的子目录可以授权');
});
check('命令行建议优先;建议的目录是根目录或家目录同样拒绝', () => {
  const sugg = (dirs) => [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'localSettings' }, { type: 'addDirectories', directories: dirs, destination: 'session' }];
  assert.deepEqual(W('/a.txt', { suggestions: sugg([REAL]) }), { dirs: [REAL], refused: false });
  assert.equal(W(join(WORK, 'x.txt'), { suggestions: sugg(['/']) }).refused, true);
  assert.equal(W(join(WORK, 'x.txt'), { suggestions: sugg([HOME]) }).refused, true);
  assert.equal(W(join(WORK, 'x.txt'), { suggestions: sugg([join(T, 'homelink')]) }).refused, true, '建议目录经软链接指向家目录');
});
check('非写文件工具:已存在的目录取它本身,否则取所在目录;推不出目录按拒绝', () => {
  assert.deepEqual(R({ blockedPath: join(WORK, 'exist'), toolName: 'Bash', cwd: WORK, home: HOME }), { dirs: [join(WORK, 'exist')], refused: false });
  assert.deepEqual(R({ blockedPath: join(WORK, 'nope'), toolName: 'Bash', cwd: WORK, home: HOME }), { dirs: [WORK], refused: false });
  assert.deepEqual(R({ blockedPath: 'rel/a', toolName: 'Bash', cwd: null, home: HOME }), { dirs: [], refused: true });
  assert.deepEqual(R({ blockedPath: '', toolName: 'Write', cwd: WORK, home: HOME }), { dirs: [], refused: true });
});
check('Windows(path.win32):盘根、UNC 共享根、家目录(不分大小写)拒绝;普通目录与相对路径照常', () => {
  const fsApi = { realpathSync() { throw new Error('no fs'); }, statSync() { throw new Error('no fs'); } };
  const Win = (blockedPath, extra = {}) => R({ blockedPath, toolName: 'Write', cwd: 'D:\\work', home: 'C:\\Users\\Me', pathApi: path.win32, fsApi, ...extra });
  assert.deepEqual(Win('C:\\a.txt'), { dirs: ['C:\\'], refused: true });
  assert.deepEqual(Win('d:\\a.txt'), { dirs: ['d:\\'], refused: true });
  assert.equal(Win('\\\\srv\\share\\a.txt').refused, true);
  assert.equal(Win('c:\\users\\me\\a.txt').refused, true);
  assert.deepEqual(Win('D:\\work\\x\\a.txt'), { dirs: ['D:\\work\\x'], refused: false });
  assert.deepEqual(Win('sub\\a.txt'), { dirs: ['D:\\work\\sub'], refused: false });
  assert.equal(Win('D:\\w\\a.txt', { suggestions: [{ type: 'addDirectories', directories: ['C:\\'], destination: 'session' }] }).refused, true);
  assert.equal(isRootHomeOrAncestor('C:\\', null, path.win32), true);
  assert.equal(isRootHomeOrAncestor('D:\\Users', 'C:\\Users\\Me', path.win32), false, '别的盘上的同名目录不是上级');
});
check('家目录的上级(/Users、/home、C:\\Users)拒绝;家目录的下级与其他顶层目录(/tmp、/etc、/opt/x)允许', () => {
  const noFs = { realpathSync() { throw new Error('no fs'); }, statSync() { throw new Error('no fs'); } };
  const P = (d, home) => R({ suggestions: [{ type: 'addDirectories', directories: [d], destination: 'session' }], home, fsApi: noFs });
  assert.equal(P('/Users', '/Users/me').refused, true);
  assert.equal(P('/Users/', '/Users/me').refused, true);
  assert.equal(P('/home', '/home/u').refused, true);
  assert.equal(P('/Users/me', '/Users/me').refused, true);
  for (const d of ['/Users/me/proj', '/Users/mex', '/tmp', '/tmp/x', '/etc', '/opt/x', '/home/u2']) assert.equal(P(d, d.startsWith('/home') ? '/home/u' : '/Users/me').refused, false, d);
  const Win = (d) => R({ suggestions: [{ type: 'addDirectories', directories: [d], destination: 'session' }], home: 'C:\\Users\\Me', pathApi: path.win32, fsApi: noFs });
  assert.equal(Win('C:\\Users').refused, true);
  assert.equal(Win('c:\\users').refused, true, 'Windows 不分大小写');
  assert.equal(Win('C:\\Users\\Me\\proj').refused, false);
  assert.equal(Win('C:\\Users\\Other').refused, false);
  assert.equal(isRootHomeOrAncestor('/Users', '/Users/me'), true);
});
check('家目录经软链接给出:按真实路径比,家目录本身与其上级都拒绝,下级允许', () => {
  const viaLink = (blockedPath) => R({ blockedPath, toolName: 'Write', cwd: WORK, home: join(T, 'homelink') });
  assert.equal(viaLink(join(HOME, 'a.txt')).refused, true);
  assert.equal(viaLink(join(T, 'a.txt')).refused, true, 'T 是真实家目录的上级');
  assert.equal(viaLink(join(HOME, 'proj', 'a.txt')).refused, false);
});
check('大小写:macOS 下 /users、/USERS/、家目录换大小写都拒绝,家目录下级换大小写仍允许;linux 按原样比', () => {
  const noFs = { realpathSync() { throw new Error('no fs'); }, statSync() { throw new Error('no fs'); } };
  const M = (d, platform = 'darwin') => R({ suggestions: [{ type: 'addDirectories', directories: [d], destination: 'session' }], home: '/Users/me', fsApi: noFs, platform });
  for (const d of ['/users', '/USERS/', '/users/ME', '/USERS/Me/']) assert.equal(M(d).refused, true, d);
  for (const d of ['/USERS/me/Proj', '/users/ME/proj/sub']) assert.equal(M(d).refused, false, d);
  assert.equal(M('/users', 'linux').refused, false, 'linux 区分大小写:/users 不是 /Users 的上级');
  assert.equal(M('/Users', 'linux').refused, true);
  assert.equal(isRootHomeOrAncestor('/users', '/Users/me', path.posix, 'darwin'), true);
  if (process.platform === 'darwin') {
    assert.equal(W(join(T, 'HOME', 'a.txt')).refused, true, '真实文件系统:家目录换大小写的写法拒绝');
    assert.equal(W(join(T, 'HOME', 'Proj', 'a.txt')).refused, false, '真实文件系统:家目录下级换大小写允许');
  }
});
rmSync(T, { recursive: true, force: true });
if (failed) { console.log(`check-r225-dir-auth: ${failed} 项失败`); process.exit(1); }
console.log('check-r225-dir-auth: 全部通过');
