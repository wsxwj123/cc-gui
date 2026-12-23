#!/usr/bin/env node
// r288 黑盒验收（后端与跨平台协议部分）：
// 1. allApps 总开关 + 面板凭证校验 + 禁止名单硬拦截
// 2. 一键组合授权 & 批量多选 apps 授权（含混入禁止应用整批 403 拒绝）
// 3. Windows 枚举脚本支持运行中窗口进程优先、超时放宽至 ≥12s、listApps({ noCache: true }) 强制刷新
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKTREE = join(HERE, '..', '..', '..');
const PRELOAD = pathToFileURL(join(WORKTREE, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;
const CONTROL_URL = pathToFileURL(join(WORKTREE, 'server', 'computer-use', 'cu-control.js')).href;
const MANIFEST_URL = pathToFileURL(join(WORKTREE, 'server', 'computer-use', 'cu-manifest.js')).href;
const APPS_URL = pathToFileURL(join(WORKTREE, 'server', 'computer-use', 'cu-apps.js')).href;
const TOKEN_URL = pathToFileURL(join(WORKTREE, 'server', 'computer-use', 'grant-token.js')).href;

const tmpHome = fs.mkdtempSync(join(os.tmpdir(), 'r288-api-'));
try {
  const script = `
import assert from 'node:assert/strict';
const { createComputerUseControl } = await import(process.env.R288_CONTROL);
const { buildManifest } = await import(process.env.R288_MANIFEST);
const { listInstalledAppsAsync, clearWindowsAppsCache } = await import(process.env.R288_APPS);
const { getGrantToken } = await import(process.env.R288_TOKEN);

const token = getGrantToken();
let restartCalls = 0;
let listAppsCalls = 0;
const fakeInstalled = [
  { id: 'com.apple.TextEdit', name: 'TextEdit' },
  { id: 'com.apple.Notes', name: 'Notes' },
  { id: 'com.apple.Terminal', name: 'Terminal' },
  { id: 'com.claudegui.desktop', name: 'CC-GUI' },
];

const ctl = createComputerUseControl({
  platform: 'darwin',
  listApps: async () => { listAppsCalls += 1; return fakeInstalled; },
  onRestart: async () => { restartCalls += 1; },
});

// T-A1: 开启 allApps 无凭证必须 403
let denied = null;
try { await ctl.updateGrants({ allApps: true }, { credential: '' }); } catch (e) { denied = e; }
assert.equal(denied?.status, 403, '无凭证开启 allApps 必须 403');
assert.equal(denied?.code, 'CU_GRANT_FORBIDDEN');

// T-A2: 一次请求一键组合开启多项权限（allApps + screenScope + clipboard + browserProfile + foreground）
const beforeRestarts = restartCalls;
const combined = await ctl.updateGrants({
  allApps: true,
  screenScope: true,
  clipboard: true,
  browserProfile: true,
  foreground: { granted: true, minutes: 60 },
}, { credential: token });
assert.equal(combined.allApps, true, '一键组合应开启 allApps');
assert.equal(combined.screenScope, true, '一键组合应开启 screenScope');
assert.equal(combined.clipboard, true, '一键组合应开启 clipboard');
assert.equal(combined.browserProfile, true, '一键组合应开启 browserProfile');
assert.equal(combined.foreground?.granted, true, '一键组合应开启 foreground');
assert.ok(restartCalls - beforeRestarts <= 1, '一键组合权限只应触发至多 1 次重启');

// T-A3: allApps=true 生成 manifest 时纳入所有普通应用，但仍强拦禁止名单（Terminal / CC-GUI）
const manifest = buildManifest({
  grants: { allApps: { granted: true, grantedAt: '2026-06-01T00:00:00.000Z' }, apps: {} },
  allInstalledApps: fakeInstalled,
  platformName: 'darwin',
});
const manifestIds = manifest.resources.apps.map((a) => a.bundle_id);
assert.ok(manifestIds.includes('com.apple.TextEdit'), 'allApps manifest 应包含普通应用 TextEdit');
assert.ok(manifestIds.includes('com.apple.Notes'), 'allApps manifest 应包含普通应用 Notes');
assert.ok(!manifestIds.includes('com.apple.Terminal'), 'allApps 绝不能放行禁止名单 Terminal');
assert.ok(!manifestIds.includes('com.claudegui.desktop'), 'allApps 绝不能放行禁止名单 CC-GUI');

// T-A4: 关闭 allApps 不需要凭证
const turnedOff = await ctl.updateGrants({ allApps: false }, { credential: '' });
assert.equal(turnedOff.allApps, false, '撤销 allApps 不需要凭证');

// T-A5: 批量授权 apps 数组 —— 混入禁止名单必须整批 403 拒绝且不部分落盘
let batchDenied = null;
try {
  await ctl.updateGrants({
    apps: [
      { bundleId: 'com.apple.TextEdit', name: 'TextEdit' },
      { bundleId: 'com.apple.Terminal', name: 'Terminal' },
    ],
  }, { credential: token });
} catch (e) { batchDenied = e; }
assert.equal(batchDenied?.status, 403, '批量授权含禁止应用必须 403');
assert.equal(batchDenied?.code, 'CU_APP_FORBIDDEN');
const afterDenied = await ctl.getGrants();
assert.equal(afterDenied.apps.length, 0, '批量授权被拒后不得部分写入普通应用');

// T-A6: 合法批量授权多个普通应用一次生效
const batchOk = await ctl.updateGrants({
  apps: [
    { bundleId: 'com.apple.TextEdit', name: 'TextEdit' },
    { bundleId: 'com.apple.Notes', name: 'Notes' },
  ],
}, { credential: token });
const ids = batchOk.apps.map((a) => a.bundleId).sort();
assert.deepEqual(ids, ['com.apple.Notes', 'com.apple.TextEdit'], '批量授权应一次性写入全部普通应用');

// T-A7: Windows 枚举脚本含运行中桌面窗口进程(MainWindowHandle)、超时 >= 12000ms、支持 running 来源优先级
clearWindowsAppsCache();
let seenTimeout = 0;
let seenScript = '';
const winList = await listInstalledAppsAsync({
  platform: 'win32',
  noCache: true,
  fileExists: () => true,
  realpath: (p) => p,
  async execFile(_file, args, opts) {
    seenTimeout = opts.timeout;
    seenScript = args[args.length - 1];
    return {
      stdout: JSON.stringify([
        { source: 'running', name: 'WeChat', path: 'C:\\\\Apps\\\\WeChat\\\\WeChat.exe' },
        { source: 'startmenu', name: 'WeChat Shortcut', path: 'C:\\\\Apps\\\\WeChat\\\\WeChat.exe' },
      ]),
      stderr: '',
    };
  },
});
assert.ok(seenTimeout >= 12000, 'Windows 枚举超时应放宽至 >= 12000ms，实际 ' + seenTimeout);
assert.ok(seenScript.includes('MainWindowHandle'), 'Windows 枚举脚本应扫描当前运行中带主窗口的应用');
assert.ok(!seenScript.includes('"'), 'Windows PowerShell 脚本不得含双引号');
assert.equal(winList.length, 1);
assert.equal(winList[0].name, 'WeChat', '运行中窗口应用优先级应最高');

console.log('r288 check-api: all 7 checks passed');
`;

  const res = spawnSync(process.execPath, ['--import', PRELOAD, '--input-type=module', '-e', script], {
    env: {
      ...process.env,
      CU_TEST_HOME: tmpHome,
      HOME: tmpHome,
      R288_CONTROL: CONTROL_URL,
      R288_MANIFEST: MANIFEST_URL,
      R288_APPS: APPS_URL,
      R288_TOKEN: TOKEN_URL,
    },
    encoding: 'utf8',
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  assert.equal(res.status, 0, `check-api 子进程失败(code=${res.status})`);
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
