#!/usr/bin/env node
// r356 白盒安全与边界回归单测：覆盖 R1 审查 4 项致命 + 5 项重要复现用例与边界守卫。
// Run: node tests/unit/check-r356-accel-infra.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hasNestedQuantifier, scanFiles } from '../../scripts/check-static-safety-gate.mjs';
import { pathsOverlap } from '../../scripts/atomic-swap-dir.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}\n      ${err?.stack || err}`);
  }
}

function runNode(args, opts = {}) {
  return spawnSync(process.execPath, args, {
    cwd: opts.cwd || ROOT,
    env: { ...process.env, ...(opts.env || {}) },
    encoding: 'utf8',
    timeout: opts.timeout || 30_000,
  });
}

function runCmd(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    cwd: opts.cwd || ROOT,
    env: { ...process.env, ...(opts.env || {}) },
    encoding: 'utf8',
    timeout: opts.timeout || 30_000,
  });
}

// ============================================================================
// 1. prepare-prod-modules.mjs（致命 1 + 重要 4）
// ============================================================================
await check('1. prepare-prod-modules 拒绝空参、根路径、仓库互为父子及软链目标，且绝不删毁 cwd/目标', () => {
  const prep = path.join(ROOT, 'scripts', 'prepare-prod-modules.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-u-prep-'));
  try {
    const sentinel = path.join(tmp, 'keep.txt');
    fs.writeFileSync(sentinel, 'alive');

    // 空参 --out "" 与 --out= 绝不能退化成 process.cwd() 删除 cwd
    for (const args of [['--out', ''], ['--out='], ['--out', '   ']]) {
      const r = runNode([prep, ...args], { cwd: tmp });
      assert.notEqual(r.status, 0, `空参 ${JSON.stringify(args)} 必须报错`);
      assert.ok(fs.existsSync(sentinel), '空参失败后 cwd 内文件必须完好');
    }

    // 根路径、仓库本身、仓库父目录、仓库子目录
    const rootParent = path.dirname(ROOT);
    for (const badOut of [path.parse(ROOT).root, ROOT, rootParent, path.join(ROOT, 'tmp-sub-out')]) {
      const r = runNode([prep, '--out', badOut]);
      assert.notEqual(r.status, 0, `危险目标 ${badOut} 必须被拒绝`);
    }

    // 软链目标指向仓库
    const symOut = path.join(tmp, 'sym-to-root');
    fs.symlinkSync(ROOT, symOut);
    const rSym = runNode([prep, '--out', symOut]);
    assert.notEqual(rSym.status, 0, '软链 --out 必须被拒绝');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await check('2. prepare-prod-modules optional->required 升级、仓外软链拦截、fallbackDisk 递归、peer 过滤与复杂 exports', () => {
  const prep = path.join(ROOT, 'scripts', 'prepare-prod-modules.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-u-prep-graph-'));
  try {
    // (a) optional 跳过后再被必选引用必须报错，且已有旧 outDir 不被破坏
    const proj1 = path.join(tmp, 'proj-opt-upgrade');
    const out1 = path.join(tmp, 'out-1');
    fs.mkdirSync(path.join(proj1, 'node_modules', 'pkg-a'), { recursive: true });
    fs.mkdirSync(path.join(proj1, 'node_modules', 'pkg-b'), { recursive: true });
    fs.mkdirSync(out1, { recursive: true });
    fs.writeFileSync(path.join(out1, 'old.txt'), 'preserve-me');
    fs.writeFileSync(path.join(proj1, 'package.json'), JSON.stringify({
      name: 'p1',
      dependencies: { 'pkg-a': '1.0.0', 'pkg-b': '1.0.0' },
    }));
    fs.writeFileSync(path.join(proj1, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { 'pkg-a': '1.0.0', 'pkg-b': '1.0.0' } },
        'node_modules/pkg-a': { optionalDependencies: { 'missing-x': '1.0.0' } },
        'node_modules/pkg-b': { dependencies: { 'missing-x': '1.0.0' } },
        'node_modules/missing-x': { version: '1.0.0', optional: true },
      },
    }));
    const r1 = runNode([prep, '--root', proj1, '--out', out1, '--verify']);
    assert.notEqual(r1.status, 0, '先 optional 缺失后被必选引用时必须失败');
    assert.equal(fs.readFileSync(path.join(out1, 'old.txt'), 'utf8'), 'preserve-me', '失败时原 outDir 不得被删毁');

    // (b) 仓外软链依赖包拦截
    const outsideDir = path.join(tmp, 'outside-pkg');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'package.json'), JSON.stringify({ name: 'evil', main: 'index.js' }));
    fs.writeFileSync(path.join(outsideDir, 'index.js'), 'export default 1;\n');
    const proj2 = path.join(tmp, 'proj-symlink');
    fs.mkdirSync(path.join(proj2, 'node_modules'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(proj2, 'node_modules', 'evil'));
    fs.writeFileSync(path.join(proj2, 'package.json'), JSON.stringify({ name: 'p2', dependencies: { evil: '1.0.0' } }));
    fs.writeFileSync(path.join(proj2, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: { '': { dependencies: { evil: '1.0.0' } }, 'node_modules/evil': { version: '1.0.0' } },
    }));
    const r2 = runNode([prep, '--root', proj2, '--out', path.join(tmp, 'out-2')]);
    assert.notEqual(r2.status, 0, '指向仓库外部的软链依赖必须被拒绝');

    // (c) fallbackDisk 递归读取磁盘 package.json + 过滤 dev 可选 peer + 嵌套条件/子路径 exports
    const proj3 = path.join(tmp, 'proj-complex');
    const nm3 = path.join(proj3, 'node_modules');
    for (const d of ['top-pkg', 'indirect-pkg', 'dev-opt-peer', 'subpath-only']) {
      fs.mkdirSync(path.join(nm3, d, 'dist'), { recursive: true });
    }
    fs.writeFileSync(path.join(nm3, 'top-pkg', 'package.json'), JSON.stringify({
      name: 'top-pkg',
      dependencies: { 'indirect-pkg': '1.0.0' },
      peerDependencies: { 'dev-opt-peer': '1.0.0' },
      peerDependenciesMeta: { 'dev-opt-peer': { optional: true } },
      exports: { '.': { node: { import: ['./dist/missing.mjs', './dist/real.mjs'] } } },
    }));
    fs.writeFileSync(path.join(nm3, 'top-pkg', 'dist', 'real.mjs'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(nm3, 'indirect-pkg', 'package.json'), JSON.stringify({ name: 'indirect-pkg', main: 'index.js' }));
    fs.writeFileSync(path.join(nm3, 'indirect-pkg', 'index.js'), 'export const ind = 2;\n');
    fs.writeFileSync(path.join(nm3, 'dev-opt-peer', 'package.json'), JSON.stringify({ name: 'dev-opt-peer', main: 'index.js' }));
    fs.writeFileSync(path.join(nm3, 'dev-opt-peer', 'index.js'), 'export const d = 3;\n');
    fs.writeFileSync(path.join(nm3, 'subpath-only', 'package.json'), JSON.stringify({
      name: 'subpath-only',
      exports: { './sub': './dist/sub.js' },
    }));
    fs.writeFileSync(path.join(nm3, 'subpath-only', 'dist', 'sub.js'), 'export const s = 4;\n');

    fs.writeFileSync(path.join(proj3, 'package.json'), JSON.stringify({
      name: 'p3',
      dependencies: { 'top-pkg': '1.0.0', 'subpath-only': '1.0.0' },
      devDependencies: { 'dev-opt-peer': '1.0.0' },
    }));
    // 刻意不把 top-pkg 写入 lockfile，验证 fallbackDisk 读磁盘 package.json 展开 indirect-pkg
    fs.writeFileSync(path.join(proj3, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { 'top-pkg': '1.0.0', 'subpath-only': '1.0.0' } },
        'node_modules/subpath-only': { version: '1.0.0' },
        'node_modules/dev-opt-peer': { version: '1.0.0', dev: true },
      },
    }));
    const out3 = path.join(tmp, 'out-3');
    const r3 = runNode([prep, '--root', proj3, '--out', out3, '--verify']);
    assert.equal(r3.status, 0, `复杂闭包投影须通过: ${r3.stderr}\n${r3.stdout}`);
    assert.ok(fs.existsSync(path.join(out3, 'indirect-pkg', 'index.js')), 'fallbackDisk 须递归补全 indirect-pkg');
    assert.ok(!fs.existsSync(path.join(out3, 'dev-opt-peer')), 'peerOptional 且 dev=true 须被过滤');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. atomic-swap-dir.mjs（致命 2）
// ============================================================================
await check('3. atomic-swap-dir 拦截空参/根路径/软链源/重叠路径并安全处理悬空软链', () => {
  const swap = path.join(ROOT, 'scripts', 'atomic-swap-dir.mjs');
  // pathsOverlap 根路径修复验证
  assert.equal(pathsOverlap(path.parse(ROOT).root, ROOT), true, '文件系统根必须与任意子路径判为重叠');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-u-swap-'));
  try {
    const src = path.join(tmp, 'src');
    const dst = path.join(tmp, 'dst');
    const bk = path.join(tmp, 'bk');
    fs.mkdirSync(src);
    fs.mkdirSync(dst);
    fs.writeFileSync(path.join(src, 'v.txt'), 'new');
    fs.writeFileSync(path.join(dst, 'v.txt'), 'old');

    // 空参拒退
    assert.notEqual(runNode([swap, '--src', '', '--dst', dst, '--backup', bk]).status, 0);
    assert.notEqual(runNode([swap, '--src', src, '--dst=', '--backup', bk]).status, 0);
    assert.equal(fs.readFileSync(path.join(dst, 'v.txt'), 'utf8'), 'old');

    // 根路径拒退
    assert.notEqual(runNode([swap, '--src', src, '--dst', path.parse(ROOT).root, '--backup', bk]).status, 0);

    // src 为软链拒退且不伤 dst
    const symSrc = path.join(tmp, 'sym-src');
    fs.symlinkSync(src, symSrc);
    assert.notEqual(runNode([swap, '--src', symSrc, '--dst', dst, '--backup', bk]).status, 0);
    assert.equal(fs.readFileSync(path.join(dst, 'v.txt'), 'utf8'), 'old');

    // 悬空软链 dst / backup 均可安全替换
    const danglingDst = path.join(tmp, 'dangling-dst');
    const danglingBk = path.join(tmp, 'dangling-bk');
    fs.symlinkSync(path.join(tmp, 'non-existent-target-1'), danglingDst);
    fs.symlinkSync(path.join(tmp, 'non-existent-target-2'), danglingBk);
    const rDang = runNode([swap, '--src', src, '--dst', danglingDst, '--backup', danglingBk]);
    assert.equal(rDang.status, 0, `悬空软链 dst/backup 须能安全处理: ${rDang.stderr}`);
    assert.equal(fs.readFileSync(path.join(danglingDst, 'v.txt'), 'utf8'), 'new');
    assert.ok(fs.lstatSync(danglingBk).isSymbolicLink(), '原悬空软链 dst 应被完整备份到 backup');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. check-parallel-lock.sh（致命 3 + 重要 1）
// ============================================================================
await check('4. check-parallel-lock 封堵子目录绕过、中文路径转义、无 --base merge、软链、双源缺失与重设保护', () => {
  const lockScript = path.join(ROOT, 'scripts', 'check-parallel-lock.sh');
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-u-lock-'));
  const lockDir = path.join(tmpRepo, '.locks');
  const git = (args) => execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 't@e.com']);
    git(['config', 'user.name', 'T']);
    fs.mkdirSync(path.join(tmpRepo, 'tests/acceptance/中文 套件'), { recursive: true });
    fs.mkdirSync(path.join(tmpRepo, 'sub/dir'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests/acceptance/中文 套件/用例.mjs'), 'export const c = 1;\n');
    fs.writeFileSync(path.join(tmpRepo, 'sub/dir/f.js'), 'export const f = 1;\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);

    // 非法任务名白名单拦截
    for (const badName of ['../evil', '-bad', 'a/b', 'a..b', '.dot']) {
      const rBad = runCmd('bash', [lockScript, '--set', badName, '--lock-dir', lockDir], { cwd: tmpRepo });
      assert.notEqual(rBad.status, 0, `非法任务名 ${badName} 须被拒`);
    }

    // 从子目录设锁，并验证正常通过
    const rSet = runCmd('bash', [lockScript, '--set', 'task1', '--lock-dir', lockDir], { cwd: path.join(tmpRepo, 'sub/dir') });
    assert.equal(rSet.status, 0, `子目录设锁须成功: ${rSet.stderr}`);

    // 新提交后不传 --force 重设锁必须拒绝，传 --force 允许
    fs.writeFileSync(path.join(tmpRepo, 'sub/dir/f.js'), 'export const f = 2;\n');
    git(['add', '.']);
    git(['commit', '-m', 'work']);
    assert.notEqual(
      runCmd('bash', [lockScript, '--set', 'task1', '--lock-dir', lockDir], { cwd: tmpRepo }).status,
      0,
      '已有不同 commit 的锁未传 --force 须拒绝覆盖',
    );

    // 破坏双源一致性（删锁文件）必须失败
    const lf = path.join(lockDir, 'task1.lock');
    const savedLf = fs.readFileSync(lf, 'utf8');
    fs.unlinkSync(lf);
    assert.notEqual(
      runCmd('bash', [lockScript, 'task1', '--lock-dir', lockDir], { cwd: tmpRepo }).status,
      0,
      '缺少锁文件破坏双源时必须失败',
    );
    fs.writeFileSync(lf, savedLf);

    // 子目录工作区修改中文路径测试（未提交）：必须拦截（子目录 + core.quotePath=false）
    fs.appendFileSync(path.join(tmpRepo, 'tests/acceptance/中文 套件/用例.mjs'), '// dirty\n');
    assert.notEqual(
      runCmd('bash', [lockScript, 'task1', '--lock-dir', lockDir], { cwd: path.join(tmpRepo, 'sub/dir') }).status,
      0,
      '子目录下中文路径脏修改必须拦截',
    );
    git(['checkout', '--', 'tests/acceptance']);

    // 未传 --base 时通过野分支 merge 变更 tests/acceptance/ 必须拦截
    git(['checkout', '-b', 'rogue', 'HEAD~1']);
    fs.writeFileSync(path.join(tmpRepo, 'tests/acceptance/中文 套件/用例.mjs'), 'export const c = 999;\n');
    git(['add', '.']);
    git(['commit', '-m', 'rogue tamper']);
    git(['checkout', 'main']);
    git(['merge', '--no-ff', 'rogue', '-m', 'merge rogue']);
    assert.notEqual(
      runCmd('bash', [lockScript, 'task1', '--lock-dir', lockDir], { cwd: tmpRepo }).status,
      0,
      '未指定 --base 时通过 merge 篡改 tests/acceptance/ 必须拦截',
    );
    git(['reset', '--hard', 'HEAD~1']);

    // tests/acceptance 下 symlink(120000) 必须被设锁与核查拦截
    fs.symlinkSync('../../sub/dir/f.js', path.join(tmpRepo, 'tests/acceptance/evil-link.mjs'));
    git(['add', 'tests/acceptance/evil-link.mjs']);
    git(['commit', '-m', 'add symlink']);
    assert.notEqual(
      runCmd('bash', [lockScript, '--set', 'taskSym', '--lock-dir', lockDir], { cwd: tmpRepo }).status,
      0,
      '含 symlink 的 tests/acceptance 必须拒绝设锁',
    );
    assert.notEqual(
      runCmd('bash', [lockScript, 'task1', '--lock-dir', lockDir], { cwd: tmpRepo }).status,
      0,
      '含 symlink 的 tests/acceptance 核查必须拦截',
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. check-static-safety-gate.mjs（致命 4 + 重要 5 + 建议 3）
// ============================================================================
await check('5. check-static-safety-gate 可安全 import、ReDoS 精准判别、深度防爆栈、规则 3/4/5 全边界通过', async () => {
  // 直接调用已 import 的 hasNestedQuantifier（证明 import 未触发 process.exit）
  const safePatterns = [
    ['^(?:(?:[a-zA-Z0-9-]+\\.)*localhost\\.?|127\\.0\\.0\\.1|\\[::1\\])(?::\\d{1,5})?(?:[/?#]|$)', 'i'],
    ['(["\'])\\/(?:[^/"\'\\r\\n]+\\/)+[^"\'\\r\\n]{1,512}\\1', 'g'],
    ['(?<![A-Za-z0-9:/.-])\\/(?:[A-Za-z0-9._-]+\\/){2,}[^\\s\'",:;()[\\]{}<>]+', 'g'],
    ['^(\\d+|\\d+\\s*-\\s*\\d+)(\\s*,\\s*(\\d+|\\d+\\s*-\\s*\\d+))*$', ''],
    ['^(?:\\.{1,2}|~)(?:\\/+(?:\\*+|\\?+))*\\/?$', ''],
    ['^v?\\d+(?:\\.\\d+)*$', 'i'],
  ];
  for (const [pat, flg] of safePatterns) {
    assert.equal(hasNestedQuantifier(pat, flg), false, `安全生产正则不得误报: /${pat}/${flg}`);
  }

  const badPatterns = ['(a+)+$', '(\\w+)*$', '([^/]+)+$', '(a|a)+$', '(a|ab)+$', '(,a+a+)+$'];
  for (const pat of badPatterns) {
    assert.equal(hasNestedQuantifier(pat, ''), true, `经典 ReDoS 必须命中: /${pat}/`);
  }

  // 深度上限防爆栈
  const deep = '('.repeat(300) + 'a' + ')'.repeat(300);
  assert.doesNotThrow(() => hasNestedQuantifier(deep, ''));

  // 规则 3 括号平衡与样式上下文 + 规则 4 CSS.escape 放行与新变体拦截 + 规则 5 TS .js->.ts 环检测
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-u-gate-'));
  try {
    const okFile = path.join(tmp, 'ok.jsx');
    fs.writeFileSync(okFile, [
      'export const hint = "禁止写 calc(100dvh - 10px) 自算高度";',
      'export const q1 = (id) => document.querySelector(`#${CSS.escape(id)}`);',
      'export const q2 = (i) => document.querySelector(`#panel [data-i="${i}"]`);',
      'export const C = () => <div className="h-[var(--app-h,calc(100dvh-40px))]" style={{ height: "var(--app-h, calc(100dvh - 40px))" }} />;',
    ].join('\n'));
    const okRes = await scanFiles([okFile]);
    assert.deepEqual(okRes.violations, [], `合法样例须 0 误报: ${JSON.stringify(okRes.violations)}`);

    const badFile = path.join(tmp, 'bad.jsx');
    const jsProto = ['java', 'script:'].join('');
    fs.writeFileSync(badFile, [
      'export const m1 = (el, id) => el.matches("#" + id);',
      'export const m2 = (el, id) => el.closest(`#${id}`);',
      `export const j1 = (el) => { el.href = "${jsProto}alert(1)"; };`,
      `export const j2 = (x) => { location.href = \`${jsProto}\${x}\`; };`,
      'export const V = () => <div style={{ height: "calc(100dvh - var(--app-h, 0px))" }} />;',
    ].join('\n'));
    const badRes = await scanFiles([badFile]);
    assert.ok(badRes.violations.filter((v) => v.rule === 'unsafe-dom-or-href').length >= 4, '规则 4 新变体须全拦截');
    assert.ok(badRes.violations.some((v) => v.rule === 'raw-viewport-unit'), '规则 3 var() 外部裸 100dvh 须拦截');

    // TS ESM .js -> .ts 循环导入映射
    const tsA = path.join(tmp, 'tsA.ts');
    const tsB = path.join(tmp, 'tsB.ts');
    fs.writeFileSync(tsA, "import { b } from './tsB.js'; export const a = (): number => b();\n");
    fs.writeFileSync(tsB, "import { a } from './tsA.js'; export const b = (): number => a();\n");
    const cycRes = await scanFiles([tsA, tsB]);
    assert.ok(cycRes.violations.some((v) => v.rule === 'esm-static-cycle'), 'TS .js -> .ts 相对导入环须检出');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. run-eslint-cached.mjs & run-units-parallel.mjs & usage-stats.js（重要 2/3 + 建议 1/2/4）
// ============================================================================
await check('6. run-eslint-cached 区分 flags 哈希、支持 cwd 相对路径且空外部目录告警非零', () => {
  const script = path.join(ROOT, 'scripts', 'run-eslint-cached.mjs');
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-u-ecache-'));
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-u-eempty-'));
  try {
    // 仓库根 cwd 下传 client/src/... 相对路径
    const r1 = runNode([script, 'client/src/utils/chatLinks.js'], { env: { CGUI_ESLINT_CACHE_DIR: cacheDir } });
    assert.equal(r1.status, 0, `相对 cwd 路径须通过: ${r1.stderr}`);
    const r2 = runNode([script, '--max-warnings', '0', 'client/src/utils/chatLinks.js'], { env: { CGUI_ESLINT_CACHE_DIR: cacheDir } });
    assert.equal(r2.status, 0, `带 flags 须通过: ${r2.stderr}`);
    const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.json'));
    assert.ok(files.length >= 2, `不同 extraFlags 须隔离为不同哈希缓存文件，实际: ${JSON.stringify(files)}`);

    // 空外部目录须告警并退非零
    const rEmpty = runNode([script, emptyDir], { env: { CGUI_ESLINT_CACHE_DIR: cacheDir } });
    assert.notEqual(rEmpty.status, 0, '空外部目录须返回非零');
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

await check('7. run-units-parallel 校验非法 --grep、完整隔离环境与写前合并 timings', () => {
  const runner = path.join(ROOT, 'scripts', 'run-units-parallel.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-u-pool-'));
  try {
    const rBadGrep = runNode([runner, '--grep', '[unclosed', '--no-sandbox']);
    assert.notEqual(rBadGrep.status, 0, '非法 --grep 正则须明确报错');

    const probe = path.join(tmp, 'probe.mjs');
    const envOut = path.join(tmp, 'env.json');
    fs.writeFileSync(
      probe,
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({ HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA, TMPDIR: process.env.TMPDIR }));\n`,
    );
    const timingsFile = path.join(tmp, 'timings.json');
    fs.writeFileSync(timingsFile, JSON.stringify({ 'existing/other.mjs': 999 }));

    const r = runNode([runner, '--files', 'probe.mjs', '--no-sandbox', '--timings-file', timingsFile], { cwd: tmp });
    assert.equal(r.status, 0, `相对 cwd 的 --files 须执行成功: ${r.stderr}`);

    const captured = JSON.parse(fs.readFileSync(envOut, 'utf8'));
    assert.ok(captured.APPDATA && captured.APPDATA.startsWith(captured.HOME), 'APPDATA 须隔离在独立 HOME 内');
    assert.ok(captured.LOCALAPPDATA && captured.LOCALAPPDATA.startsWith(captured.HOME), 'LOCALAPPDATA 须隔离在独立 HOME 内');

    const savedTimings = JSON.parse(fs.readFileSync(timingsFile, 'utf8'));
    assert.equal(savedTimings['existing/other.mjs'], 999, '写回 timings 须保留磁盘既有记录');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await check('8. check-parallel-lock 非 first-parent 最终树不变量、--force 覆盖与 usage-stats stopUsageStatsWarmup 导出', async () => {
  const { stopUsageStatsWarmup } = await import('../../server/services/usage-stats.js');
  assert.equal(typeof stopUsageStatsWarmup, 'function', 'usage-stats 须导出 stopUsageStatsWarmup');
  assert.doesNotThrow(() => stopUsageStatsWarmup());

  const lockScript = path.join(ROOT, 'scripts', 'check-parallel-lock.sh');
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-u-lock-nonfp-'));
  const lockDir = path.join(tmpRepo, '.locks');
  const git = (args) => execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 't@e.com']);
    git(['config', 'user.name', 'T']);
    fs.mkdirSync(path.join(tmpRepo, 'tests/acceptance/old'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests/acceptance/old/a.mjs'), '1\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);

    git(['checkout', '-b', 'feat-x']);
    fs.mkdirSync(path.join(tmpRepo, 'tests/acceptance/x'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests/acceptance/x/x.mjs'), 'x\n');
    git(['add', '.']);
    git(['commit', '-m', 'add x']);
    assert.equal(runCmd('bash', [lockScript, '--set', 'taskX', '--lock-dir', lockDir], { cwd: tmpRepo }).status, 0);

    // 显式 --force 允许更新已有锁至新 commit
    fs.writeFileSync(path.join(tmpRepo, 'impl.js'), 'export const x = 1;\n');
    git(['add', 'impl.js']);
    git(['commit', '-m', 'impl x']);
    assert.equal(runCmd('bash', [lockScript, '--set', 'taskX', '--lock-dir', lockDir, '--force'], { cwd: tmpRepo }).status, 0);

    // main 合并 feat-x 后，HEAD 的 first-parent 为原 main，LOCK_COMMIT 位于第二父（非 first-parent 路径）
    git(['checkout', 'main']);
    fs.writeFileSync(path.join(tmpRepo, 'main-other.js'), 'export const m = 1;\n');
    git(['add', 'main-other.js']);
    git(['commit', '-m', 'main advance']);
    const baseBeforeMerge = git(['rev-parse', 'HEAD']);
    git(['merge', '--no-ff', 'feat-x', '-m', 'merge feat-x into main']);

    // 干净合入：OWN_FILES(x) 一致，其余(old) 与 baseBeforeMerge 一致 → 通过
    const rOk = runCmd('bash', [lockScript, 'taskX', '--base', baseBeforeMerge, '--lock-dir', lockDir], { cwd: tmpRepo });
    assert.equal(rOk.status, 0, `干净非 first-parent 合入须通过: ${rOk.stderr}`);

    // R2 致命 1：--base 传 HEAD 或包含 LOCK_COMMIT 的合入后 main 必须强拒绝（防止 Fail-Open）
    const rBaseHead = runCmd('bash', [lockScript, 'taskX', '--base', 'HEAD', '--lock-dir', lockDir], { cwd: tmpRepo });
    assert.notEqual(rBaseHead.status, 0, '--base HEAD 包含当前 HEAD 必须拒绝');
    const rBaseMain = runCmd('bash', [lockScript, 'taskX', '--base', 'main', '--lock-dir', lockDir], { cwd: tmpRepo });
    assert.notEqual(rBaseMain.status, 0, '非 first-parent 路径 --base 包含 LOCK_COMMIT 必须拒绝');

    // 未传 --base 且 tests/acceptance 相对 LOCK_COMMIT 有异时须拦截，此处反向在合并提交篡改 old 后核查须拦截
    git(['reset', '--hard', baseBeforeMerge]);
    git(['merge', '--no-commit', '--no-ff', 'feat-x']);
    fs.appendFileSync(path.join(tmpRepo, 'tests/acceptance/old/a.mjs'), '// tampered in non-fp merge\n');
    git(['add', 'tests/acceptance/old/a.mjs']);
    git(['commit', '-m', 'evil merge']);
    const rBad = runCmd('bash', [lockScript, 'taskX', '--base', baseBeforeMerge, '--lock-dir', lockDir], { cwd: tmpRepo });
    assert.notEqual(rBad.status, 0, '非 first-parent 路径篡改非本任务测试必须被最终树不变量拦截');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

await check('9. R2 回归：多行任务名注入、字面通配路径、跨迭代无界 ReDoS、行内纯 type 导入与缺失 --files 报错', async () => {
  // 9a) 多行任务名注入必须被 bash 原生 case 整串拒绝
  const lockScript = path.join(ROOT, 'scripts', 'check-parallel-lock.sh');
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-u-r2-lock-'));
  const lockDir = path.join(tmpRepo, '.locks');
  const git = (args) => execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 't@e.com']);
    git(['config', 'user.name', 'T']);
    fs.mkdirSync(path.join(tmpRepo, 'tests/acceptance/lit-[a]'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests/acceptance/lit-[a]/t.mjs'), 'export const t = 1;\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);

    for (const badMultiline of ['valid\n/tmp/evil', 'valid\rfoo', '\nvalid']) {
      const r = runCmd('bash', [lockScript, '--set', badMultiline, '--lock-dir', lockDir], { cwd: tmpRepo });
      assert.notEqual(r.status, 0, `含换行/回车的任务名 ${JSON.stringify(badMultiline)} 必须拒绝`);
    }

    assert.equal(runCmd('bash', [lockScript, '--set', 'litTask', '--lock-dir', lockDir], { cwd: tmpRepo }).status, 0);
    // 路径含 [a] 字符时 --literal-pathspecs 准确校验
    fs.writeFileSync(path.join(tmpRepo, 'tests/acceptance/lit-[a]/t.mjs'), 'export const t = 2;\n');
    git(['add', '.']);
    git(['commit', '-m', 'tamper lit']);
    assert.notEqual(
      runCmd('bash', [lockScript, 'litTask', '--lock-dir', lockDir], { cwd: tmpRepo }).status,
      0,
      '含 [a] 通配符字面路径篡改必须拦截',
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }

  // 9b) 跨迭代首尾无界碰撞 ReDoS 必须命中
  assert.equal(hasNestedQuantifier('(\\s*,\\s*)+$', ''), true, '(\\s*,\\s*)+$ 跨迭代空白碰撞须拦截');
  assert.equal(hasNestedQuantifier('(?:a+ba+)+$', ''), true, '(?:a+ba+)+$ 跨迭代首尾碰撞须拦截');

  // 9c) 符号链接调用入口不静默空跑 + 显式 --files 缺失报错 + 行内纯 type 导入不报环
  const tmpGate = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-u-r2-gate-'));
  try {
    const symGate = path.join(tmpGate, 'gate-link.mjs');
    fs.symlinkSync(path.join(ROOT, 'scripts', 'check-static-safety-gate.mjs'), symGate);
    const rSym = runNode([symGate, '--selftest']);
    assert.equal(rSym.status, 0);
    assert.ok(rSym.stdout.includes('PASS'), '通过软链执行 check-static-safety-gate 必须真实执行不得静默空跑');

    const rMissing = runNode([path.join(ROOT, 'scripts', 'check-static-safety-gate.mjs'), '--files', path.join(tmpGate, 'no-such-file.js')]);
    assert.notEqual(rMissing.status, 0, '显式 --files 指向不存在文件必须报错非零');

    const t1 = path.join(tmpGate, 'typeA.ts');
    const t2 = path.join(tmpGate, 'typeB.ts');
    fs.writeFileSync(t1, "import { type B } from './typeB.js'; export interface A { b?: B; }\n");
    fs.writeFileSync(t2, "import { type A } from './typeA.js'; export interface B { a?: A; }\n");
    const typeRes = await scanFiles([t1, t2]);
    assert.deepEqual(typeRes.violations, [], '行内纯 type 导入环不应误报运行时 ESM 循环');

    const symSwap = path.join(tmpGate, 'swap-link.mjs');
    fs.symlinkSync(path.join(ROOT, 'scripts', 'atomic-swap-dir.mjs'), symSwap);
    const rSwapMissing = runNode([symSwap, '--src', path.join(tmpGate, 'missing'), '--dst', path.join(tmpGate, 'd'), '--backup', path.join(tmpGate, 'b')]);
    assert.notEqual(rSwapMissing.status, 0, '通过软链执行 atomic-swap-dir 必须真实运行校验并返回非零');
  } finally {
    fs.rmSync(tmpGate, { recursive: true, force: true });
  }
});

await check('10. R2 回归：run-units-parallel 混合大小写隔离键去重、run-eslint-cached 相对 -c 归一化、prepare-prod-modules devOptional 过滤', () => {
  // 10a) 混合大小写重复环境键（如 temp/home）不会在隔离环境中并存泄漏宿主机路径
  const runner = path.join(ROOT, 'scripts', 'run-units-parallel.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-u-r2-misc-'));
  try {
    const probe = path.join(tmp, 'env-case.mjs');
    const outFile = path.join(tmp, 'keys.json');
    fs.writeFileSync(
      probe,
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(Object.keys(process.env).filter((k) => ['HOME','TMPDIR','TEMP','TMP'].includes(k.toUpperCase()))));\n`,
    );
    const r = runNode([runner, '--files', probe, '--no-sandbox', '--timings-file', path.join(tmp, 't.json')], {
      env: { temp: '/should-not-leak', home: '/should-not-leak' },
    });
    assert.equal(r.status, 0, `混合大小写 env 测试须通过: ${r.stderr}`);
    const keys = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.ok(!keys.includes('temp') && !keys.includes('home'), `隔离 env 不得残留混合大小写宿主机键: ${JSON.stringify(keys)}`);

    // 10b) 从仓库根传相对路径 -c client/eslint.config.js 经绝对路径归一化正常执行
    const cacheDir = path.join(tmp, 'ecache');
    const rCfg = runNode(
      [path.join(ROOT, 'scripts', 'run-eslint-cached.mjs'), '-c', 'client/eslint.config.js', 'client/src/utils/chatLinks.js'],
      { cwd: ROOT, env: { CGUI_ESLINT_CACHE_DIR: cacheDir } },
    );
    assert.equal(rCfg.status, 0, `相对路径 -c 须归一化为绝对路径并成功执行: ${rCfg.stderr}`);

    // 10c) prepare-prod-modules 排除 devOptional 可选 peer + 透传已安装 optional 包的 optional 子依赖
    const proj = path.join(tmp, 'proj-devopt');
    const nm = path.join(proj, 'node_modules');
    for (const d of ['main-pkg', 'opt-parent', 'dev-opt-pkg']) {
      fs.mkdirSync(path.join(nm, d), { recursive: true });
      fs.writeFileSync(path.join(nm, d, 'package.json'), JSON.stringify({ name: d, main: 'index.js' }));
      fs.writeFileSync(path.join(nm, d, 'index.js'), 'export default 1;\n');
    }
    fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({
      name: 'p-devopt',
      dependencies: { 'main-pkg': '1.0.0' },
      optionalDependencies: { 'opt-parent': '1.0.0' },
    }));
    fs.writeFileSync(path.join(proj, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { 'main-pkg': '1.0.0' }, optionalDependencies: { 'opt-parent': '1.0.0' } },
        'node_modules/main-pkg': {
          version: '1.0.0',
          peerDependencies: { 'dev-opt-pkg': '1.0.0' },
          peerDependenciesMeta: { 'dev-opt-pkg': { optional: true } },
        },
        'node_modules/opt-parent': {
          version: '1.0.0',
          optional: true,
          dependencies: { 'missing-opt-child': '1.0.0' },
        },
        'node_modules/missing-opt-child': { version: '1.0.0', optional: true },
        'node_modules/dev-opt-pkg': { version: '1.0.0', devOptional: true },
      },
    }));
    const outMod = path.join(tmp, 'out-mod');
    const rPrep = runNode([path.join(ROOT, 'scripts', 'prepare-prod-modules.mjs'), '--root', proj, '--out', outMod, '--verify']);
    assert.equal(rPrep.status, 0, `devOptional 过滤与 optional 子依赖透传须通过: ${rPrep.stderr}`);
    assert.ok(!fs.existsSync(path.join(outMod, 'dev-opt-pkg')), 'devOptional 可选 peer 不得进入生产目录');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await check('11. R3 回归：--files "" 退出码 2 与 check-parallel-lock Windows 盘符绝对 --lock-dir 判定', () => {
  // 11a) 显式 --files "" 或 --files= 或孤立 --files 必须返回退出码 2，绝不静默回退 --selftest 退 0
  const gate = path.join(ROOT, 'scripts', 'check-static-safety-gate.mjs');
  for (const args of [['--files', ''], ['--files='], ['--files', ' , '], ['--files']]) {
    const r = runNode([gate, ...args]);
    assert.equal(r.status, 2, `${JSON.stringify(args)} 必须返回退出码 2，实际: ${r.status}`);
  }

  // 11b) check-parallel-lock.sh 传入 Windows 盘符绝对路径 --lock-dir（正/反斜杠）不拼接 ORIG_PWD 前缀
  const lockScript = path.join(ROOT, 'scripts', 'check-parallel-lock.sh');
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-u-r3-winlock-'));
  const git = (args) => execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 't@e.com']);
    git(['config', 'user.name', 'T']);
    fs.mkdirSync(path.join(tmpRepo, 'tests/acceptance/s'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests/acceptance/s/a.mjs'), '1\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);

    for (const winDir of ['C:/r356-win-locks-probe', 'D:\\r356-win-locks-probe']) {
      const r = runCmd('bash', [lockScript, 'taskWin', '--lock-dir', winDir], { cwd: tmpRepo });
      assert.notEqual(r.status, 0);
      assert.ok(r.stderr.includes(`${winDir}/taskWin.lock`), `stderr 须保留原始 Windows 绝对路径，实际: ${r.stderr}`);
      assert.ok(!r.stderr.includes(`${tmpRepo}/${winDir}`), `Windows 盘符绝对路径不得拼接 ORIG_PWD 前缀: ${r.stderr}`);
    }
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

console.log(`\ncheck-r356-accel-infra: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
