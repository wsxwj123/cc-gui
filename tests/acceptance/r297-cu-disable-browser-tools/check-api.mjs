import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(__dirname, '../../..');

// 通过 CU_TEST_HOME 隔离真实 ~/.claude-gui/（若由 run.sh 预注入则复用，否则建临时目录）
const ownTmp = !process.env.CU_TEST_HOME;
const tmpHome = process.env.CU_TEST_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'r297-cu-api-'));
process.env.CU_TEST_HOME = tmpHome;

const BROWSER_TOOLS = [
  'get_browser_state',
  'browser_prepare',
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_select',
  'browser_dialog',
  'browser_pointer',
];

async function main() {
  const { readGrants, writeGrants, defaultGrants } = await import(pathToFileURL(path.join(WORKTREE, 'server/computer-use/cu-grants.js')).href);
  const toolPolicy = await import(pathToFileURL(path.join(WORKTREE, 'server/computer-use/cu-tool-policy.js')).href);
  const { buildManifest, manifestToYaml, buildPolicy } = await import(pathToFileURL(path.join(WORKTREE, 'server/computer-use/cu-manifest.js')).href);
  const { createControl } = await import(pathToFileURL(path.join(WORKTREE, 'server/computer-use/cu-control.js')).href);

  // 1. 默认 grants.disableBrowserTools 为 false
  const def = defaultGrants();
  assert.equal(def.disableBrowserTools?.granted, false, '默认 disableBrowserTools 应为 false');

  // 2. cu-tool-policy 单源表：关闭时包含 8 个浏览器工具，开启时完全移除并加入 disallowedTools
  assert.equal(typeof toolPolicy.allowedToolsFor, 'function', 'cu-tool-policy 应导出 allowedToolsFor');
  const openDefault = toolPolicy.openToolNamesFor(null, { disableBrowserTools: false });
  for (const t of BROWSER_TOOLS) {
    assert.ok(openDefault.includes(t), `默认开放工具应包含 ${t}`);
  }
  const openDisabled = toolPolicy.openToolNamesFor(null, { disableBrowserTools: true });
  const allowedDisabled = toolPolicy.allowedToolsFor(null, { disableBrowserTools: true });
  const disallowedDisabled = toolPolicy.disallowedToolsFor(null, { disableBrowserTools: true });
  for (const t of BROWSER_TOOLS) {
    assert.ok(!openDisabled.includes(t), `禁用内置浏览器工具后 openToolNamesFor 不应含 ${t}`);
    assert.ok(!allowedDisabled.includes(`mcp__ccgui-computer-use__${t}`), `禁用后 allowedToolsFor 不应含 ${t}`);
    assert.ok(disallowedDisabled.includes(`mcp__ccgui-computer-use__${t}`), `禁用后 disallowedToolsFor 应包含 ${t}`);
  }
  // 普通桌面工具仍保留
  assert.ok(openDisabled.includes('click') && openDisabled.includes('get_accessibility_tree'), '禁用浏览器工具不应影响普通桌面操控工具');

  // 3. manifest 与 policy：即使 browserProfile=true，禁用开关开启时也硬性收窄为 profiles=[] 且不含 8 个浏览器工具
  const gOn = {
    ...defaultGrants(),
    browserProfile: { granted: true, grantedAt: '2026-12-23T00:00:00Z' },
    disableBrowserTools: { granted: true, grantedAt: '2026-12-23T00:00:00Z' },
  };
  const m = buildManifest({ grants: gOn, sessionBrowserProfile: true });
  assert.deepEqual(m.resources.browser.profiles, [], 'disableBrowserTools=true 时 resources.browser.profiles 必须为空数组');
  for (const t of BROWSER_TOOLS) {
    assert.ok(!m.allow.tools.includes(t), `manifest allow.tools 不应含 ${t}`);
  }
  for (const fg of [false, true]) {
    const p = buildPolicy({ foreground: fg, disableBrowserTools: true });
    const allowTools = p.allow?.tools || [];
    const ruleTools = (p.allow?.rules || []).map((r) => r.tool);
    for (const t of BROWSER_TOOLS) {
      assert.ok(!allowTools.includes(t), `policy(fg=${fg}) allow.tools 不应含 ${t}`);
      assert.ok(!ruleTools.includes(t), `policy(fg=${fg}) allow.rules 不应含 ${t}`);
    }
  }

  // 4. 控制面 API：GET/PUT disableBrowserTools 持久化与往返
  const ctrl = createControl({
    readGrants,
    writeGrants,
    readState: () => ({ enabled: true, thirdPartyLoad: true }),
    updateState: () => {},
    syncRuntime: async () => ({ ok: true }),
    syncSession: async () => ({ ok: true }),
    listApps: async () => [],
  });
  const g0 = await ctrl.getGrants();
  assert.equal(g0.disableBrowserTools, false, 'GET /grants 初始 disableBrowserTools 应为 false');

  const put1 = await ctrl.putGrants({ disableBrowserTools: true }, { hasCredential: true });
  assert.equal(put1.ok, true);
  assert.equal(put1.disableBrowserTools, true);
  assert.equal((await ctrl.getGrants()).disableBrowserTools, true, 'disableBrowserTools=true 应持久化');

  const put2 = await ctrl.putGrants({ disableBrowserTools: false }, { hasCredential: true });
  assert.equal(put2.ok, true);
  assert.equal(put2.disableBrowserTools, false);
  assert.equal((await ctrl.getGrants()).disableBrowserTools, false, 'disableBrowserTools=false 应持久化');

  // 5. 若存在本地 vendor/cua-driver，验证禁用浏览器工具生成的 manifest 可被真实驱动接受启动
  const bin = path.join(WORKTREE, 'vendor/cua-driver/CuaDriver.app/Contents/MacOS/cua-driver');
  if (fs.existsSync(bin)) {
    const mf = path.join(tmpHome, 'disabled-browser-manifest.yaml');
    const sock = path.join(tmpHome, 'probe.sock');
    fs.writeFileSync(mf, manifestToYaml(m));
    const child = spawn(bin, [
      'serve', '--socket', sock, '--permission-mode', 'standard',
      '--capability-manifest', mf, '--approve-capability-manifest',
      '--no-permissions-gate', '--embedded',
    ], {
      env: { ...process.env, HOME: tmpHome, TMPDIR: tmpHome, CUA_TELEMETRY_ENABLED: '0', CUA_DRIVER_RS_TELEMETRY_ENABLED: '0', CUA_DRIVER_RS_UPDATE_CHECK: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const started = await new Promise((resolve) => {
      const t0 = Date.now();
      child.on('exit', () => resolve(false));
      const iv = setInterval(() => {
        if (fs.existsSync(sock)) { clearInterval(iv); child.kill('SIGTERM'); resolve(true); }
        else if (Date.now() - t0 > 4000) { clearInterval(iv); child.kill('SIGKILL'); resolve(false); }
      }, 50);
    });
    assert.equal(started, true, `真实 cua-driver 应接受禁用浏览器工具后的 manifest，stderr=${stderr.slice(0, 200)}`);
  }

  console.log('PASS r297 check-api (5/5)');
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => { if (ownTmp) fs.rmSync(tmpHome, { recursive: true, force: true }); });
