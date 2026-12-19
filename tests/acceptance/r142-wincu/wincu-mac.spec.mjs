// r142-wincu / W-D01..W-D03 —— macOS 侧状态与 doctor 契约（r250 新接口）。
//
// 旧引擎的 capabilities/lockscreen 与 win32 专属的 inputMode/uiaReady 字段已删除；
// 平台分工按 INTERFACE §3.1/§7：macOS 的 permissions 有值、sessionZero:false、appIdKind 为 bundleId。
//
// 跑法:tests/acceptance/r142-wincu/run-isolated.sh --platform darwin
import { test, expect } from '@playwright/test';
import { api, platform, EnvironmentBlocked } from './helpers/harness.mjs';

const DELETED = ['capabilities', 'lockscreen', 'inputMode', 'uiaReady', 'helperPath', 'mcpPath', 'nodePath', 'registered', 'registeredNodeMissing'];

test.beforeAll(async () => {
  if (platform() !== 'darwin') throw new EnvironmentBlocked(`本文件要求 CGUI_TEST_PLATFORM=darwin(当前 ${platform()})`);
  const r = await api('/api/computer-use/status');
  if (r.status !== 200) throw new EnvironmentBlocked(`/api/computer-use/status 不可用(HTTP ${r.status})`);
});

test('W-D01 darwin 的 /status:permissions 有值、sessionZero 为 false，已删字段不出现', async () => {
  const { body } = await api('/api/computer-use/status');
  expect(body.permissions && typeof body.permissions === 'object', 'macOS 的 permissions 应为对象').toBeTruthy();
  expect(typeof body.permissions.accessibility).toBe('boolean');
  expect(typeof body.permissions.screenRecording).toBe('boolean');
  expect(body.permissions.hostApp && typeof body.permissions.hostApp === 'object').toBeTruthy();
  expect(body.sessionZero).toBe(false);
  for (const key of DELETED) {
    expect(Object.prototype.hasOwnProperty.call(body, key), `已删字段 ${key} 不应出现`).toBe(false);
  }
});

test('W-D02 darwin 的 /status:appIdKind 为 bundleId，supported 为 true', async () => {
  const { body } = await api('/api/computer-use/status');
  expect(body.appIdKind, '§3.1:macOS 的应用身份是 bundle id').toBe('bundleId');
  expect(body.supported).toBe(true);
  expect(body.platform).toBe('darwin');
});

test('W-D03 darwin 的 doctor 判据不许被放宽(缺授权时仍 ok:false + CU_PERMISSION_REQUIRED)', async () => {
  const { body } = await api('/api/computer-use/doctor', { method: 'POST' });
  expect(typeof body.ok, 'doctor 应返回布尔 ok').toBe('boolean');
  expect(body.hostApp && typeof body.hostApp === 'object').toBeTruthy();
  for (const key of ['driver', 'runtime', 'accessibility', 'screenRecording', 'interactiveSession']) {
    const c = body.checks?.[key];
    expect(c, `doctor.checks.${key} 应存在`).toBeTruthy();
    expect(c.ok === null || typeof c.ok === 'boolean').toBe(true);
    expect(typeof c.detail).toBe('string');
  }
  if (body.checks.accessibility.ok === false || body.checks.screenRecording.ok === false) {
    expect(body.ok, '缺系统授权时 doctor.ok 必须是 false').toBe(false);
    expect(body.code, '缺系统授权时 doctor 给 CU_PERMISSION_REQUIRED').toBe('CU_PERMISSION_REQUIRED');
  }
});
