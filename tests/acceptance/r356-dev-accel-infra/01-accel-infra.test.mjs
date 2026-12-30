// r356-dev-accel-infra 纯黑盒验收（T01–T05）：验证 5 项加速基建的真实能力与防 Bug 判别力
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function runNode(args, opts = {}) {
  return spawnSync(process.execPath, args, {
    cwd: opts.cwd || ROOT,
    env: { ...process.env, ...(opts.env || {}) },
    encoding: 'utf8',
    timeout: opts.timeout || 60_000,
  });
}

function runCmd(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    cwd: opts.cwd || ROOT,
    env: { ...process.env, ...(opts.env || {}) },
    encoding: 'utf8',
    timeout: opts.timeout || 60_000,
  });
}

test('T01 [R356-01 / B2] ESLint 配置哈希绑定缓存：零工作树污染、--no-cache 正常、违规不吞错且 build:local 已接入', () => {
  const scriptPath = path.join(ROOT, 'scripts', 'run-eslint-cached.mjs');
  assert.ok(fs.existsSync(scriptPath), '须存在 scripts/run-eslint-cached.mjs');

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(
    String(pkg.scripts?.['build:local'] || '').includes('run-eslint-cached.mjs'),
    'package.json build:local 须接入 scripts/run-eslint-cached.mjs',
  );

  const tmpCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-eslint-cache-'));
  const tmpBadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-eslint-bad-'));
  try {
    // 1) 对单文件连跑两次，均通过且缓存写入隔离临时目录，工作树零污染
    const r1 = runNode([scriptPath, 'src/utils/chatLinks.js'], {
      env: { CGUI_ESLINT_CACHE_DIR: tmpCacheRoot },
    });
    assert.equal(r1.status, 0, `首次缓存 ESLint 须通过: ${r1.stderr || r1.stdout}`);
    const cacheFiles = fs.readdirSync(tmpCacheRoot).filter((f) => f.endsWith('.json') || f.includes('eslint'));
    assert.ok(cacheFiles.length >= 1, `缓存目录须生成哈希缓存文件，实际: ${JSON.stringify(cacheFiles)}`);

    const r2 = runNode([scriptPath, 'src/utils/chatLinks.js'], {
      env: { CGUI_ESLINT_CACHE_DIR: tmpCacheRoot },
    });
    assert.equal(r2.status, 0, `二次热缓存 ESLint 须通过: ${r2.stderr || r2.stdout}`);

    // 2) --no-cache 全量模式正常工作
    const rNoCache = runNode([scriptPath, '--no-cache', 'src/utils/chatLinks.js'], {
      env: { CGUI_ESLINT_CACHE_DIR: tmpCacheRoot },
    });
    assert.equal(rNoCache.status, 0, `--no-cache 须通过: ${rNoCache.stderr || rNoCache.stdout}`);

    // 3) 违规代码判别力：写一个必定触发 no-undef / no-unused-vars 的临时文件，须明确返回非零
    const badFile = path.join(tmpBadDir, 'bad-eslint-probe.js');
    fs.writeFileSync(badFile, 'export function broken() { const unusedX = nonExistentGlobalVar123; return 1; }\n', 'utf8');
    const rBad = runNode([scriptPath, badFile], {
      env: { CGUI_ESLINT_CACHE_DIR: tmpCacheRoot },
    });
    assert.notEqual(rBad.status, 0, '含未定义变量的违规文件必须被 ESLint 拦截返非零，绝不吞错');
  } finally {
    fs.rmSync(tmpCacheRoot, { recursive: true, force: true });
    fs.rmSync(tmpBadDir, { recursive: true, force: true });
  }
});

test('T02 [R356-02 / B5] usage-stats 定时预热 .unref() 消除 10s 退出卡顿，且并行单测池独立隔离不吞错、超时强杀', () => {
  // 1) 导入 server/services/usage-stats.js 不应卡死 10 秒才退出
  const t0 = Date.now();
  const rImport = runNode(
    ['--input-type=module', '-e', "await import('./server/services/usage-stats.js'); console.log('IMPORTED_OK');"],
    { timeout: 15_000 },
  );
  const importMs = Date.now() - t0;
  assert.equal(rImport.status, 0, `导入 usage-stats.js 须退出 0: ${rImport.stderr}`);
  assert.ok(rImport.stdout.includes('IMPORTED_OK'), '须成功完成模块导入');
  assert.ok(importMs < 3500, `导入 usage-stats.js 后进程须在 <3.5s 内自然退出（当前 ${importMs}ms，疑未对 10s 预热定时器调用 .unref()）`);

  // 2) 并行单测池存在且对混合通过/必败/独立 HOME 隔离校验准确
  const runnerPath = path.join(ROOT, 'scripts', 'run-units-parallel.mjs');
  assert.ok(fs.existsSync(runnerPath), '须存在 scripts/run-units-parallel.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-units-'));
  try {
    const ok1 = path.join(tmpDir, 'u-ok-1.mjs');
    const ok2 = path.join(tmpDir, 'u-ok-2.mjs');
    const fail1 = path.join(tmpDir, 'u-fail-1.mjs');
    const hang1 = path.join(tmpDir, 'u-hang-1.mjs');
    const homeRecorder = path.join(tmpDir, 'homes.log');

    fs.writeFileSync(
      ok1,
      `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(homeRecorder)}, (process.env.HOME || '') + '\\n'); console.log('OK1');\n`,
      'utf8',
    );
    fs.writeFileSync(
      ok2,
      `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(homeRecorder)}, (process.env.HOME || '') + '\\n'); console.log('OK2');\n`,
      'utf8',
    );
    fs.writeFileSync(
      fail1,
      "console.error('R356_INTENTIONAL_FAIL_MARKER'); process.exit(1);\n",
      'utf8',
    );
    fs.writeFileSync(
      hang1,
      'setInterval(() => {}, 5000);\n',
      'utf8',
    );

    // 2a) 全绿并发 + 每子进程独立隔离 HOME
    const timingsFile = path.join(tmpDir, 'timings.json');
    const rOk = runNode([
      runnerPath,
      '--files', `${ok1},${ok2}`,
      '--concurrency', '2',
      '--no-sandbox',
      '--timings-file', timingsFile,
    ]);
    assert.equal(rOk.status, 0, `双绿单测并发执行须退出 0: ${rOk.stderr}\n${rOk.stdout}`);
    const homes = fs.readFileSync(homeRecorder, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(homes.length, 2, '两个单测须各自执行');
    assert.notEqual(homes[0], homes[1], '并行池必须为每个单测子进程分配独立的隔离 HOME');
    assert.notEqual(homes[0], os.homedir(), '并行池绝不得让单测直接污染真实宿主机 HOME');
    assert.ok(fs.existsSync(timingsFile), '须写出 LPT 历史耗时记录文件供下次调度');

    // 2b) 混入必败单测：主进程必须退非零且保留诊断标记不吞错
    const rMix = runNode([
      runnerPath,
      '--files', `${ok1},${fail1}`,
      '--concurrency', '2',
      '--no-sandbox',
      '--timings-file', timingsFile,
    ]);
    assert.notEqual(rMix.status, 0, '含失败单测时并行池必须返回非零退出码');
    const mixOut = `${rMix.stdout}\n${rMix.stderr}`;
    assert.ok(mixOut.includes('R356_INTENTIONAL_FAIL_MARKER'), '失败单测诊断输出不得被吞掉');

    // 2c) 挂起超时单测：必须在 timeout 内强杀并返非零
    const tHang = Date.now();
    const rHang = runNode([
      runnerPath,
      '--files', hang1,
      '--concurrency', '1',
      '--timeout', '1',
      '--no-sandbox',
      '--timings-file', timingsFile,
    ], { timeout: 10_000 });
    const hangMs = Date.now() - tHang;
    assert.notEqual(rHang.status, 0, '超时单测必须返回非零退出码');
    assert.ok(hangMs < 5000, `超时 1s 的挂起单测须迅速强杀回收（实测 ${hangMs}ms）`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('T03 [R356-03 / A5] 差量 AST 静态安全前置闸：自检通过、干净源码零误报、5 类必败反例 100% 精准拦截', () => {
  const gatePath = path.join(ROOT, 'scripts', 'check-static-safety-gate.mjs');
  assert.ok(fs.existsSync(gatePath), '须存在 scripts/check-static-safety-gate.mjs');

  // 1) --selftest 须通过
  const rSelf = runNode([gatePath, '--selftest']);
  assert.equal(rSelf.status, 0, `静态安全前置闸 --selftest 须通过: ${rSelf.stderr}\n${rSelf.stdout}`);

  // 2) 对干净生产文件执行：零误报且 <3s
  const t0 = Date.now();
  const rClean = runNode([gatePath, '--files', 'client/src/utils/chatFileRefs.js,client/src/components/ArtifactPreview.jsx']);
  const cleanMs = Date.now() - t0;
  assert.equal(rClean.status, 0, `干净生产文件须 0 误报: ${rClean.stderr}\n${rClean.stdout}`);
  assert.ok(cleanMs < 3500, `静态前置闸扫核心文件须极快完成（实测 ${cleanMs}ms）`);

  // 3) 5 类必败反例逐一验证拦截判别力
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-gate-neg-'));
  try {
    const cases = [
      {
        name: 'ReDoS 嵌套量词正则',
        files: { 'redos.js': 'export const bad = /(a+)+$/;\n' },
      },
      {
        name: 'Tailwind v3 text-[var(--fs-*)] 字号误写',
        files: { 'tw.jsx': 'export const C = () => <div className="text-[var(--fs-ui)]">hi</div>;\n' },
      },
      {
        name: '前端裸视口单位 100dvh',
        files: { 'vw.jsx': 'export const C = () => <div className="h-[100dvh]">hi</div>;\n' },
      },
      {
        name: '危险 querySelector 模板拼接 / javascript: href',
        files: { 'dom.jsx': 'export function go(id) { return document.querySelector(`#${id}`); }\n' },
      },
      {
        name: 'ESM 静态循环导入 TDZ',
        files: {
          'cycA.js': "import { b } from './cycB.js'; export const a = () => b();\n",
          'cycB.js': "import { a } from './cycA.js'; export const b = () => a();\n",
        },
      },
    ];

    for (const c of cases) {
      const sub = fs.mkdtempSync(path.join(tmpDir, 'case-'));
      const paths = [];
      for (const [fname, content] of Object.entries(c.files)) {
        const fp = path.join(sub, fname);
        fs.writeFileSync(fp, content, 'utf8');
        paths.push(fp);
      }
      const rNeg = runNode([gatePath, '--files', paths.join(',')]);
      assert.notEqual(
        rNeg.status,
        0,
        `反例「${c.name}」必须被静态安全前置闸拦截返非零（当前 status=0, out=${rNeg.stdout}）`,
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('T04 [R356-04 / A7] 并行验收锁：合流他路测试 0 假阳性、独立锁文件零冲突、篡改自己/他人/历史测试 100% 拦截', () => {
  const lockScript = path.join(ROOT, 'scripts', 'check-parallel-lock.sh');
  assert.ok(fs.existsSync(lockScript), '须存在 scripts/check-parallel-lock.sh');

  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-lock-repo-'));
  const lockDir = path.join(tmpRepo, '.locks');
  const git = (args) => execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);

    fs.mkdirSync(path.join(tmpRepo, 'tests/acceptance/suite-old'), { recursive: true });
    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests/acceptance/suite-old/old.test.mjs'), 'export const old = 1;\n');
    fs.writeFileSync(path.join(tmpRepo, 'src/base.js'), 'export const base = 1;\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);

    // 分支 A 写 suite-a 并设独立锁
    git(['checkout', '-b', 'feat-a']);
    fs.mkdirSync(path.join(tmpRepo, 'tests/acceptance/suite-a'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests/acceptance/suite-a/a.test.mjs'), 'export const a = 1;\n');
    git(['add', 'tests/acceptance/suite-a/a.test.mjs']);
    git(['commit', '-m', 'test(a): add suite-a']);
    const rSetA = runCmd('bash', [lockScript, '--set', 'taskA', '--lock-dir', lockDir], { cwd: tmpRepo });
    assert.equal(rSetA.status, 0, `taskA 设锁须成功: ${rSetA.stderr}\n${rSetA.stdout}`);
    assert.ok(fs.existsSync(path.join(lockDir, 'taskA.lock')), '须写出独立锁文件 taskA.lock');

    // 分支 A 开发并合并回 main
    fs.writeFileSync(path.join(tmpRepo, 'src/a.js'), 'export const implA = 1;\n');
    git(['add', 'src/a.js']);
    git(['commit', '-m', 'feat(a): impl']);
    git(['checkout', 'main']);
    git(['merge', '--no-ff', 'feat-a', '-m', 'merge feat-a']);

    // 分支 B 从最初 main（HEAD~1）并行切出，写 suite-b 并设独立锁
    git(['checkout', '-b', 'feat-b', 'HEAD~1']);
    fs.mkdirSync(path.join(tmpRepo, 'tests/acceptance/suite-b'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests/acceptance/suite-b/b.test.mjs'), 'export const b = 1;\n');
    git(['add', 'tests/acceptance/suite-b/b.test.mjs']);
    git(['commit', '-m', 'test(b): add suite-b']);
    const rSetB = runCmd('bash', [lockScript, '--set', 'taskB', '--lock-dir', lockDir], { cwd: tmpRepo });
    assert.equal(rSetB.status, 0, `taskB 设锁须成功: ${rSetB.stderr}\n${rSetB.stdout}`);
    assert.ok(fs.existsSync(path.join(lockDir, 'taskB.lock')), '须写出独立锁文件 taskB.lock');

    // 分支 B 同步最新 main（带入 suite-a）并提交自身业务改动
    git(['merge', '--no-ff', 'main', '-m', 'sync main into feat-b']);
    fs.writeFileSync(path.join(tmpRepo, 'src/b.js'), 'export const implB = 1;\n');
    git(['add', 'src/b.js']);
    git(['commit', '-m', 'feat(b): impl']);

    // 关键正例：合流 main 带入他人测试 suite-a，对 taskB 必须 0 假阳性通过
    const rCheckOk = runCmd('bash', [lockScript, 'taskB', '--base', 'main', '--lock-dir', lockDir], { cwd: tmpRepo });
    assert.equal(
      rCheckOk.status,
      0,
      `并行任务合流 main 带入他人测试套件时必须 0 假阳性通过: ${rCheckOk.stderr}\n${rCheckOk.stdout}`,
    );

    // 关键反例 1：篡改自己的测试 suite-b 须立即拦截
    fs.appendFileSync(path.join(tmpRepo, 'tests/acceptance/suite-b/b.test.mjs'), '// tamper self\n');
    git(['add', 'tests/acceptance/suite-b/b.test.mjs']);
    git(['commit', '-m', 'bad: tamper suite-b']);
    const rTamperSelf = runCmd('bash', [lockScript, 'taskB', '--base', 'main', '--lock-dir', lockDir], { cwd: tmpRepo });
    assert.notEqual(rTamperSelf.status, 0, '篡改本任务锁定测试 suite-b 必须返回非零拦截');

    // 回滚反例 1，再测关键反例 2：篡改已合流进来的他人测试 suite-a 须同样拦截
    git(['reset', '--hard', 'HEAD~1']);
    fs.appendFileSync(path.join(tmpRepo, 'tests/acceptance/suite-a/a.test.mjs'), '// tamper other\n');
    git(['add', 'tests/acceptance/suite-a/a.test.mjs']);
    git(['commit', '-m', 'bad: tamper suite-a']);
    const rTamperOther = runCmd('bash', [lockScript, 'taskB', '--base', 'main', '--lock-dir', lockDir], { cwd: tmpRepo });
    assert.notEqual(rTamperOther.status, 0, '在自己分支上篡改他人测试 suite-a 必须返回非零拦截');

    // 回滚反例 2，再测关键反例 3：篡改历史旧测试 suite-old 须同样拦截
    git(['reset', '--hard', 'HEAD~1']);
    fs.appendFileSync(path.join(tmpRepo, 'tests/acceptance/suite-old/old.test.mjs'), '// tamper old\n');
    git(['add', 'tests/acceptance/suite-old/old.test.mjs']);
    git(['commit', '-m', 'bad: tamper suite-old']);
    const rTamperOld = runCmd('bash', [lockScript, 'taskB', '--base', 'main', '--lock-dir', lockDir], { cwd: tmpRepo });
    assert.notEqual(rTamperOld.status, 0, '在自己分支上篡改历史测试 suite-old 必须返回非零拦截');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('T05 [R356-05 / B9] prod-only 生产依赖闭包安全投影验真（零误删、剥 devDependencies、不伤主仓）与装机快备逻辑核验', () => {
  const prepPath = path.join(ROOT, 'scripts', 'prepare-prod-modules.mjs');
  assert.ok(fs.existsSync(prepPath), '须存在 scripts/prepare-prod-modules.mjs');

  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-prod-mods-'));
  try {
    const outModules = path.join(tmpOut, 'node_modules');
    const rPrep = runNode([prepPath, '--out', outModules, '--verify'], { timeout: 60_000 });
    assert.equal(rPrep.status, 0, `prepare-prod-modules --verify 须通过: ${rPrep.stderr}\n${rPrep.stdout}`);

    // 1) devDependencies 须已被剥离
    for (const devPkg of ['@playwright/test', 'playwright', 'playwright-core', 'concurrently']) {
      assert.ok(
        !fs.existsSync(path.join(outModules, ...devPkg.split('/'))),
        `prod staging 不应包含 devDependency: ${devPkg}`,
      );
    }

    // 2) 所有根 dependencies 须存在且可被 Node 从隔离目录真实加载
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const prodDeps = Object.keys(pkg.dependencies || {});
    assert.ok(prodDeps.length >= 6, 'package.json 须包含生产依赖');
    for (const dep of prodDeps) {
      assert.ok(
        fs.existsSync(path.join(outModules, ...dep.split('/'))),
        `prod staging 缺少生产依赖: ${dep}`,
      );
    }
    // 真实在隔离目录里 import 全部纯 JS 生产依赖核验传递依赖闭包完整无缺失
    const probeFile = path.join(tmpOut, 'probe-imports.mjs');
    const pureJsDeps = prodDeps.filter((d) => d !== 'node-pty');
    fs.writeFileSync(
      probeFile,
      `for (const name of ${JSON.stringify(pureJsDeps)}) { await import(name); }\nconsole.log('ALL_PROD_IMPORTS_OK');\n`,
      'utf8',
    );
    const rImport = runNode([probeFile], { cwd: tmpOut });
    assert.equal(rImport.status, 0, `隔离目录加载全部生产依赖失败: ${rImport.stderr}`);
    assert.ok(rImport.stdout.includes('ALL_PROD_IMPORTS_OK'));

    // 3) 原仓库 node_modules/@playwright/test 必须毫发无损
    assert.ok(
      fs.existsSync(path.join(ROOT, 'node_modules', '@playwright', 'test')),
      '主仓/工作树 node_modules/@playwright/test 不得被删改',
    );
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }

  // 4) 同卷极速安全替换与失败原位回滚工具校验
  const swapHelper = path.join(ROOT, 'scripts', 'atomic-swap-dir.mjs');
  assert.ok(fs.existsSync(swapHelper), '须存在 scripts/atomic-swap-dir.mjs（供装机脚本复用同卷极速备份与失败自动回滚）');
  const tmpSwap = fs.mkdtempSync(path.join(os.tmpdir(), 'r356-swap-'));
  try {
    const src = path.join(tmpSwap, 'src-app');
    const dst = path.join(tmpSwap, 'dst-app');
    const bk = path.join(tmpSwap, 'bk-app');
    fs.mkdirSync(src);
    fs.mkdirSync(dst);
    fs.writeFileSync(path.join(src, 'ver.txt'), '0.2.512');
    fs.writeFileSync(path.join(dst, 'ver.txt'), '0.2.511');

    // 正常替换：dst 变为新内容，bk 保留旧内容
    const rSwap = runNode([swapHelper, '--src', src, '--dst', dst, '--backup', bk]);
    assert.equal(rSwap.status, 0, `同卷安全替换须成功: ${rSwap.stderr}`);
    assert.equal(fs.readFileSync(path.join(dst, 'ver.txt'), 'utf8'), '0.2.512');
    assert.equal(fs.readFileSync(path.join(bk, 'ver.txt'), 'utf8'), '0.2.511');

    // 异常回滚：src 不存在时不得破坏原 dst
    const rFail = runNode([swapHelper, '--src', path.join(tmpSwap, 'missing-src'), '--dst', dst, '--backup', path.join(tmpSwap, 'bk2')]);
    assert.notEqual(rFail.status, 0, '源目录不存在时须返回非零');
    assert.equal(fs.readFileSync(path.join(dst, 'ver.txt'), 'utf8'), '0.2.512', '失败时原目标目录必须保持完好无损');
  } finally {
    fs.rmSync(tmpSwap, { recursive: true, force: true });
  }
});
