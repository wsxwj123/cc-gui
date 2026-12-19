#!/usr/bin/env node
// r250 T2 —— 驱动发现与校验(cu-driver.js):override/bundled/repo 顺序与优先级、相对路径 not_absolute、
// exec_failed(不存在/非零/超时)、version_unparsable、版本不符警告、锁文件预期版本、环境变量构造与宿主 bundle id。
// 假驱动是临时目录里的 /bin/sh 脚本,不启动真实驱动、不碰真实家目录。
// 跑法:node tests/unit/check-r250-cu-driver.mjs
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import {
  DRIVER_ENV_OVERRIDE, DRIVER_TELEMETRY_ENV, HOST_BUNDLE_ID_DEFAULT, buildDriverBaseEnv, buildMcpEnv,
  buildServeEnv, driverRelativePath, hostBundleId, parseBundleIdFromPlist, parseDriverVersion,
  readExpectedVersion, resolveDriver,
} from '../../server/computer-use/cu-driver.js';

let passed = 0;
let failed = 0;
async function check(id, title, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${id} ${title}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${id} ${title}\n     ${e.message}`);
  }
}

const base = mkdtempSync(join(os.tmpdir(), 'r250-driver-'));
let seq = 0;
function script(body) {
  seq += 1;
  const p = join(base, `fake-${seq}.sh`);
  writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(p, 0o755);
  return p;
}
function putExe(root, platform, text) {
  const full = join(root, 'vendor', 'cua-driver', driverRelativePath(platform));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `#!/bin/sh\necho "${text}"\n`, { mode: 0o755 });
  chmodSync(full, 0o755);
  return full;
}
async function main() {
  await check('D01', '版本解析与常量:输出须完全匹配 ^cua-driver (\\S+)$,路径随平台,遥测开关三项', () => {
    assert.equal(parseDriverVersion('cua-driver 0.76.7\n'), '0.76.7');
    assert.equal(parseDriverVersion('cua-driver 1.0.0-rc1'), '1.0.0-rc1');
    assert.equal(parseDriverVersion('cua-driver\n'), null);
    assert.equal(parseDriverVersion('cua-driver 0.76.7 extra'), null);
    assert.equal(parseDriverVersion('Cua Driver 0.76.7'), null);
    assert.equal(parseDriverVersion(null), null);
    assert.equal(driverRelativePath('darwin'), 'CuaDriver.app/Contents/MacOS/cua-driver');
    assert.equal(driverRelativePath('win32'), 'cua-driver.exe');
    assert.deepEqual(DRIVER_TELEMETRY_ENV, {
      CUA_TELEMETRY_ENABLED: '0', CUA_DRIVER_RS_TELEMETRY_ENABLED: '0', CUA_DRIVER_RS_UPDATE_CHECK: '0',
    });
  });

  await check('D02', 'override 非绝对路径 → not_absolute,不执行命令', async () => {
    let called = 0;
    const d = await resolveDriver({
      env: { [DRIVER_ENV_OVERRIDE]: 'relative/cua-driver' },
      platform: 'darwin', resourcesDir: null, repoRoot: join(base, 'none'),
      lockFile: join(base, 'no-lock.json'),
      exec: async () => { called += 1; return { status: 0, stdout: 'cua-driver 0.76.7\n' }; },
    });
    assert.equal(called, 0, 'not_absolute 不应执行驱动');
    assert.deepEqual(d, {
      path: 'relative/cua-driver', source: 'override', version: null,
      expectedVersion: '0.76.7', versionMismatch: false, invalidReason: 'not_absolute',
    });
  });

  await check('D03', '覆盖路径不存在→视为缺失返回 null;exec_failed:非零退出、超时(2 秒口径,测试缩短)、exec 抛错', async () => {
    const missing = await resolveDriver({
      env: { [DRIVER_ENV_OVERRIDE]: join(base, 'no-such-driver') }, platform: 'darwin',
      resourcesDir: null, repoRoot: join(base, 'none'), lockFile: join(base, 'no-lock.json'),
    });
    assert.equal(missing, null);

    const nonzero = await resolveDriver({
      env: { [DRIVER_ENV_OVERRIDE]: script('echo "cua-driver 0.76.7"; exit 3') }, platform: 'darwin',
      resourcesDir: null, repoRoot: join(base, 'none'), lockFile: join(base, 'no-lock.json'),
    });
    assert.equal(nonzero.invalidReason, 'exec_failed');
    assert.equal(nonzero.version, null);

    const slow = await resolveDriver({
      env: { [DRIVER_ENV_OVERRIDE]: script('sleep 2; echo "cua-driver 0.76.7"') }, platform: 'darwin',
      resourcesDir: null, repoRoot: join(base, 'none'), lockFile: join(base, 'no-lock.json'), timeoutMs: 150,
    });
    assert.equal(slow.invalidReason, 'exec_failed');

    const threw = await resolveDriver({
      env: { [DRIVER_ENV_OVERRIDE]: '/abs/driver' }, platform: 'darwin',
      resourcesDir: null, repoRoot: join(base, 'none'), lockFile: join(base, 'no-lock.json'),
      exec: async () => { throw new Error('boom'); },
      exists: () => true,
    });
    assert.equal(threw.invalidReason, 'exec_failed');
  });

  await check('D04', 'version_unparsable:输出不匹配模式', async () => {
    const d = await resolveDriver({
      env: { [DRIVER_ENV_OVERRIDE]: script('echo "cua-driver"') }, platform: 'darwin',
      resourcesDir: null, repoRoot: join(base, 'none'), lockFile: join(base, 'no-lock.json'),
    });
    assert.equal(d.source, 'override');
    assert.equal(d.version, null);
    assert.equal(d.invalidReason, 'version_unparsable');
  });

  await check('D05', '版本不符只置 versionMismatch:true 仍可用;expectedVersion 取锁文件,缺失退回锁定版本', async () => {
    const lock = join(base, 'lock.json');
    writeFileSync(lock, JSON.stringify({ version: '0.76.7' }));
    const ok = await resolveDriver({
      env: { [DRIVER_ENV_OVERRIDE]: script('echo "cua-driver 0.76.7"') }, platform: 'darwin',
      resourcesDir: null, repoRoot: join(base, 'none'), lockFile: lock,
    });
    assert.deepEqual(ok, {
      path: ok.path, source: 'override', version: '0.76.7', expectedVersion: '0.76.7',
      versionMismatch: false, invalidReason: null,
    });
    const mismatch = await resolveDriver({
      env: { [DRIVER_ENV_OVERRIDE]: script('echo "cua-driver 0.75.0"') }, platform: 'darwin',
      resourcesDir: null, repoRoot: join(base, 'none'), lockFile: lock,
    });
    assert.equal(mismatch.invalidReason, null);
    assert.equal(mismatch.version, '0.75.0');
    assert.equal(mismatch.expectedVersion, '0.76.7');
    assert.equal(mismatch.versionMismatch, true);
    assert.equal(readExpectedVersion({ lockFile: join(base, 'absent.json') }), '0.76.7');
    const broken = join(base, 'broken.json');
    writeFileSync(broken, '{not json');
    assert.equal(readExpectedVersion({ lockFile: broken }), '0.76.7');
  });

  await check('D06', '路径解析顺序:override > bundled > repo;macOS/Windows 路径形态;都找不到返回 null', async () => {
    const resRoot = join(base, 'Resources');
    const repoRoot = join(base, 'repo');
    const bundledExe = putExe(join(resRoot, '_up_'), 'darwin', 'cua-driver 0.76.7');
    const repoExe = putExe(repoRoot, 'darwin', 'cua-driver 0.70.0');
    const lock = join(base, 'no-lock.json');
    const opts = { env: {}, platform: 'darwin', resourcesDir: resRoot, repoRoot, lockFile: lock };

    const fromBundled = await resolveDriver(opts);
    assert.equal(fromBundled.path, bundledExe);
    assert.equal(fromBundled.source, 'bundled');
    assert.equal(fromBundled.version, '0.76.7');

    const overrideExe = script('echo "cua-driver 9.9.9"');
    const fromOverride = await resolveDriver({ ...opts, env: { [DRIVER_ENV_OVERRIDE]: overrideExe } });
    assert.equal(fromOverride.path, overrideExe);
    assert.equal(fromOverride.source, 'override');
    assert.equal(fromOverride.version, '9.9.9');
    assert.equal(fromOverride.versionMismatch, true);

    rmSync(join(resRoot, '_up_', 'vendor', 'cua-driver'), { recursive: true, force: true });
    const fromRepo = await resolveDriver(opts);
    assert.equal(fromRepo.path, repoExe);
    assert.equal(fromRepo.source, 'repo');
    assert.equal(fromRepo.version, '0.70.0');

    rmSync(join(repoRoot, 'vendor', 'cua-driver'), { recursive: true, force: true });
    assert.equal(await resolveDriver(opts), null);

    const winRoot = join(base, 'win');
    const winRepo = join(base, 'winrepo');
    const winExe = putExe(winRepo, 'win32', 'cua-driver 0.76.7');
    const win = await resolveDriver({
      env: {}, platform: 'win32', resourcesDir: join(winRoot, 'Resources'), repoRoot: winRepo, lockFile: lock,
    });
    assert.equal(win.path, winExe);
    assert.equal(win.source, 'repo');
  });

  await check('D07', '环境变量构造:白名单只留基础系统键与 CUA_FAKE_ 夹具命名空间,其它 CUA_ 键(含驱动配置键 CUA_DRIVER_*/CUA_HOME/CUA_LOG/CUA_TELEMETRY*/CUA_VNC_*/CUA_HYPRLAND_*/CUA_E2E_*)一律不继承,三个遥测/更新开关恒为关闭;extraEnv 仅供显式追加;serve 追加 EMBEDDED/HOST_BUNDLE_ID/DISABLE_RUN_SCRIPT/POLICY_FILE', () => {
    const baseEnv = buildDriverBaseEnv({
      PATH: '/bin', HOME: '/h', Path: '/p', USER: 'u', LANG: 'zh_CN.UTF-8', APPDATA: 'C:\\AppData',
      CUA_FAKE_DRIVER_LOG: '/l.jsonl', cua_fake_flag: '2', CUA_FAKE_DRIVER_SCENARIO: '/s.json',
      CUA_FOO: '1', cua_bar: '2', CUA_TELEMETRY_ENABLED: '1', CUA_DRIVER_POLICY_FILE: '/x', CUA_ANYTHING: '1',
      CUA_DRIVER_CAPABILITY_MANIFEST_FILE: '/m.json', cua_driver_custom: 'z', CUA_DRIVER_RS_TELEMETRY_ENABLED: '1',
      CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS: '1', CUA_HOME: '/evil', CUA_LOG: '/evil.log', CUA_TELEMETRY: '1',
      CUA_VNC_PASSWORD: 'p', CUA_HYPRLAND_INPUT: '1', CUA_E2E_BROWSER_STDERR: '1',
      EXISTING: 'yes', A: '1', ANTHROPIC_API_KEY: 'k', SSH_AUTH_SOCK: '/s.sock', AWS_SECRET_ACCESS_KEY: 'x',
      CCGUI_CUA_DRIVER: '/x', HTTPS_PROXY: 'http://proxy',
    });
    assert.equal(baseEnv.PATH, '/bin');
    assert.equal(baseEnv.HOME, '/h');
    assert.equal(baseEnv.Path, '/p', '大小写不敏感匹配,保留原键名');
    assert.equal(baseEnv.USER, 'u');
    assert.equal(baseEnv.LANG, 'zh_CN.UTF-8');
    assert.equal(baseEnv.APPDATA, 'C:\\AppData');
    // 锁定验收的假驱动依赖 CUA_FAKE_ 命名空间透传(CUA_FAKE_DRIVER_LOG / CUA_FAKE_DRIVER_SCENARIO),大小写不敏感
    assert.equal(baseEnv.CUA_FAKE_DRIVER_LOG, '/l.jsonl');
    assert.equal(baseEnv.CUA_FAKE_DRIVER_SCENARIO, '/s.json');
    assert.equal(baseEnv.cua_fake_flag, '2');
    // 其它 CUA_ 键(驱动会读的配置键等)与敏感变量一律不透传
    for (const k of ['CUA_FOO', 'cua_bar', 'CUA_ANYTHING', 'CUA_DRIVER_POLICY_FILE', 'CUA_DRIVER_CAPABILITY_MANIFEST_FILE', 'cua_driver_custom', 'CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS', 'CUA_HOME', 'CUA_LOG', 'CUA_TELEMETRY', 'CUA_VNC_PASSWORD', 'CUA_HYPRLAND_INPUT', 'CUA_E2E_BROWSER_STDERR', 'EXISTING', 'A', 'ANTHROPIC_API_KEY', 'SSH_AUTH_SOCK', 'AWS_SECRET_ACCESS_KEY', 'CCGUI_CUA_DRIVER', 'HTTPS_PROXY']) {
      assert.equal(baseEnv[k], undefined, `${k} 不应继承给驱动子进程`);
    }
    assert.equal(baseEnv.CUA_TELEMETRY_ENABLED, '0', '三个遥测/更新开关始终强制关闭');
    assert.equal(baseEnv.CUA_DRIVER_RS_TELEMETRY_ENABLED, '0');
    assert.equal(baseEnv.CUA_DRIVER_RS_UPDATE_CHECK, '0');
    assert.deepEqual(
      buildDriverBaseEnv({ CUA_DRIVER_POLICY_FILE: '/x', CUA_DRIVER_CAPABILITY_MANIFEST_FILE: '/m', CUA_HOME: '/evil', CUA_FAKE_FLAG: '1', CUA_TELEMETRY: '1', PATH: '/bin' }),
      { PATH: '/bin', CUA_FAKE_FLAG: '1', CUA_TELEMETRY_ENABLED: '0', CUA_DRIVER_RS_TELEMETRY_ENABLED: '0', CUA_DRIVER_RS_UPDATE_CHECK: '0' },
      '启动环境里的 CUA_ 驱动配置键不继承,只有 CUA_FAKE_ 夹具键与三个强制开关',
    );
    // extraEnv 仅供调用方显式追加;三个遥测开关在最后写入,extraEnv 覆盖不了
    const withExtra = buildDriverBaseEnv({ PATH: '/bin', CUA_ANYTHING: '1' }, { CUA_FAKE_FLAG: '2', CUA_TELEMETRY_ENABLED: '1' });
    assert.equal(withExtra.CUA_FAKE_FLAG, '2');
    assert.equal(withExtra.CUA_ANYTHING, undefined);
    assert.equal(withExtra.CUA_TELEMETRY_ENABLED, '0', 'extraEnv 不得覆盖遥测开关');
    const mcp = buildMcpEnv({ base: { EXISTING: 'yes', PATH: '/bin', CUA_FAKE: '1', CUA_FAKE_DRIVER_LOG: '/l', CUA_DRIVER_POLICY_FILE: '/attacker.yaml', CUA_HOME: '/evil' }, extraEnv: { CUA_FAKE_EXTRA: '1' } });
    assert.equal(mcp.EXISTING, undefined);
    assert.equal(mcp.PATH, '/bin');
    assert.equal(mcp.CUA_FAKE, undefined, 'CUA_FAKE 无下划线后缀不在夹具命名空间内');
    assert.equal(mcp.CUA_FAKE_DRIVER_LOG, '/l');
    assert.equal(mcp.CUA_FAKE_EXTRA, '1');
    assert.equal(mcp.CUA_HOME, undefined, 'CUA_HOME 不继承');
    assert.equal(mcp.CUA_TELEMETRY_ENABLED, '0');
    assert.equal(mcp.CUA_DRIVER_RS_TELEMETRY_ENABLED, '0');
    assert.equal(mcp.CUA_DRIVER_RS_UPDATE_CHECK, '0');
    assert.equal(mcp.CUA_DRIVER_EMBEDDED, undefined);
    assert.equal(mcp.CUA_DRIVER_POLICY_FILE, undefined, 'mcp 不继承启动环境里的策略文件路径');
    const serve = buildServeEnv({
      policyFile: '/tmp/p.yaml', hostBundleId: 'com.example.host',
      base: { PATH: '/bin', SECRET: 'no', CUA_DRIVER_POLICY_FILE: '/attacker.yaml' },
      platform: 'darwin',
      extraEnv: { CUA_FAKE_SERVE: '1', CUA_DRIVER_POLICY_FILE: '/attacker.yaml' },
    });
    assert.equal(serve.PATH, '/bin');
    assert.equal(serve.SECRET, undefined);
    assert.equal(serve.CUA_FAKE_SERVE, '1');
    assert.equal(serve.CUA_TELEMETRY_ENABLED, '0');
    assert.equal(serve.CUA_DRIVER_RS_TELEMETRY_ENABLED, '0');
    assert.equal(serve.CUA_DRIVER_RS_UPDATE_CHECK, '0');
    assert.equal(serve.CUA_DRIVER_EMBEDDED, '1');
    assert.equal(serve.CUA_DRIVER_HOST_BUNDLE_ID, 'com.example.host');
    assert.equal(serve.CUA_DRIVER_DISABLE_RUN_SCRIPT, '1');
    assert.equal(serve.CUA_DRIVER_POLICY_FILE, '/tmp/p.yaml', 'serve 强制写入本次策略文件,extraEnv/启动环境覆盖不了');
    const dflt = buildServeEnv({ base: {}, platform: 'darwin' });
    assert.equal(dflt.CUA_DRIVER_HOST_BUNDLE_ID, HOST_BUNDLE_ID_DEFAULT);
    assert.equal(dflt.CUA_DRIVER_POLICY_FILE, undefined);
  });

  await check('D08', '宿主 bundle id:从 Info.plist 解析,取不到或非法退回 com.claudegui.desktop', () => {
    const plist = '<?xml?><dict><key>CFBundleIdentifier</key>\n<string>com.claudegui.custom</string></dict>';
    assert.equal(parseBundleIdFromPlist(plist), 'com.claudegui.custom');
    assert.equal(parseBundleIdFromPlist('<dict></dict>'), null);
    assert.equal(parseBundleIdFromPlist('<key>CFBundleIdentifier</key><string>bad id!</string>'), null);
    const plistPath = join(base, 'Info.plist');
    writeFileSync(plistPath, plist);
    assert.equal(hostBundleId({ platform: 'darwin', infoPlistPath: plistPath }), 'com.claudegui.custom');
    assert.equal(
      hostBundleId({ platform: 'darwin', execPath: '/Applications/CC-GUI.app/Contents/MacOS/cc-gui', readFile: () => plist }),
      'com.claudegui.custom',
    );
    assert.equal(hostBundleId({ platform: 'darwin', execPath: '/usr/local/bin/node' }), 'com.claudegui.desktop');
    assert.equal(hostBundleId({ platform: 'win32', execPath: 'C:/node.exe' }), 'com.claudegui.desktop');
    assert.equal(hostBundleId({ platform: 'darwin', infoPlistPath: join(base, 'missing.plist') }), 'com.claudegui.desktop');
  });
}

try {
  await main();
} finally {
  rmSync(base, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
