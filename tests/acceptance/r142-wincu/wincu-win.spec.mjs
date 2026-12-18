// r142-wincu / W-01..W-05 —— 伪 win32 隔离实例上的 HTTP 契约（r250 新接口）。
//
// 跑法:tests/acceptance/r142-wincu/run-isolated.sh --platform win32
// 前置:实例用 helpers/win-preload.mjs 起(process.platform 被改成 win32),HOME = 夹具目录,
// CCGUI_CUA_DRIVER 指向夹具的自备假驱动。
//
// ⚠️ 这是"平台分派"验收,不是 Windows API 验收:真机行为见 TEST-PLAN 的 Windows 清单。
import { test, expect } from '@playwright/test';
import { api, platform, EnvironmentBlocked } from './helpers/harness.mjs';

const DELETED = ['capabilities', 'lockscreen', 'inputMode', 'uiaReady', 'helperPath', 'mcpPath', 'nodePath', 'registered', 'registeredNodeMissing'];

test.beforeAll(async () => {
  if (platform() !== 'win32') throw new EnvironmentBlocked(`本文件要求 CGUI_TEST_PLATFORM=win32(当前 ${platform()})`);
  const r = await api('/api/computer-use/status');
  if (r.status !== 200) throw new EnvironmentBlocked(`/api/computer-use/status 不可用(HTTP ${r.status})`);
  if (r.body.platform !== 'win32') {
    throw new EnvironmentBlocked(`实例报的 platform 是 ${r.body.platform},不是 win32 —— 预加载没生效?看 run-isolated.sh 的 --import`);
  }
});

test('W-01 Windows 上这张卡必须存在:supported=true、permissions=null、sessionZero 为布尔', async () => {
  const { body } = await api('/api/computer-use/status');
  expect(body.supported, '§3.1:support 判据要认 win32,否则面板仍然整张隐藏').toBe(true);
  expect(body.platform).toBe('win32');
  expect(body.permissions, '§7:Windows 的 permissions 为 null').toBeNull();
  expect(typeof body.sessionZero, '§3.1:Windows 给出 sessionZero 布尔').toBe('boolean');
});

test('W-02 顶层新字段:appIdKind=exePath、driver 六字段，旧字段不存在', async () => {
  const { body } = await api('/api/computer-use/status');
  expect(body.appIdKind, '§7:Windows 的应用身份是 exe 路径').toBe('exePath');
  if (body.driver) {
    for (const key of ['path', 'source', 'version', 'expectedVersion', 'versionMismatch', 'invalidReason']) {
      expect(Object.prototype.hasOwnProperty.call(body.driver, key), `driver.${key}`).toBe(true);
    }
    expect(body.driver.source, 'CCGUI_CUA_DRIVER 指向自备驱动').toBe('override');
  }
  for (const key of DELETED) {
    expect(Object.prototype.hasOwnProperty.call(body, key), `已删字段 ${key} 不应出现`).toBe(false);
  }
});

test('W-03 status 顶层不含旧能力表:capabilities/lockscreen 已删除', async () => {
  const { body } = await api('/api/computer-use/status');
  expect(body.capabilities, '§3.1:capabilities 已删除').toBeUndefined();
  expect(body.lockscreen, '§3.1:lockscreen 已删除').toBeUndefined();
  // 新的驱动状态以 driver 对象表达
  expect(body.driver === null || typeof body.driver === 'object').toBe(true);
});

test('W-04 doctor 在 Windows 上:accessibility/screenRecording 为 ok:null，五项检查形状齐备且不误报 CU_PERMISSION_REQUIRED', async () => {
  const { body } = await api('/api/computer-use/doctor', { method: 'POST' });
  expect(typeof body.ok).toBe('boolean');
  for (const key of ['driver', 'runtime', 'accessibility', 'screenRecording', 'interactiveSession']) {
    const c = body.checks?.[key];
    expect(c, `doctor.checks.${key} 应存在`).toBeTruthy();
    expect(c.ok === null || typeof c.ok === 'boolean').toBe(true);
    expect(typeof c.detail).toBe('string');
  }
  expect(body.checks.accessibility.ok, '§7:Windows 无 TCC，accessibility 为不适用（ok:null）').toBeNull();
  expect(body.checks.screenRecording.ok, '§7:Windows 无 TCC，screenRecording 为不适用（ok:null）').toBeNull();
  expect(body.code, 'Windows 不适用项不应触发 CU_PERMISSION_REQUIRED').not.toBe('CU_PERMISSION_REQUIRED');
});

test('W-05 不适用的项用 ok:null 表达（不是字符串 not-applicable），且只出现在 doctor 的 checks 里', async () => {
  const status = await api('/api/computer-use/status');
  const doctor = await api('/api/computer-use/doctor', { method: 'POST' });
  expect(JSON.stringify(status.body)).not.toContain('not-applicable');
  expect(doctor.body.checks?.accessibility?.ok).toBeNull();
  expect(doctor.body.checks?.screenRecording?.ok).toBeNull();
});
