// CU-B*: HTTP status/doctor contract on the built-in cua-driver computer-use surface.
// 旧引擎（mcp-server.js 的 11 个工具、actionId/snapshotId 协议、capabilities/lockscreen 字段）
// 已被 cua-driver 取代，旧 CU-A01..A15、CU-B02/B03 无对应物，已随 r250 接口删除。
import { test, expect } from '@playwright/test';
import {
  EnvironmentBlocked,
  assertCursorUnchanged,
  assertFrontUnchanged,
  cuDoctor,
  cuStatus,
  cursorBaseline,
  frontAppBaseline,
} from './helpers/cu-mcp.mjs';

const NEW_FIELDS = [
  'platform', 'supported', 'reason', 'runtimeLock', 'enabled', 'appIdKind', 'runtimeDir',
  'grantsPath', 'legacyRegistration', 'driver', 'permissions', 'sessionZero', 'runtimes',
];
const DELETED_FIELDS = [
  'helperPath', 'mcpPath', 'nodePath', 'registered', 'registeredNodeMissing', 'inputMode',
  'uiaReady', 'capabilities', 'lockscreen',
];

test('CU-B01 /status 返回新接口字段全集，已删字段不出现', async ({ request }) => {
  const { baseURL } = getBase();
  const { status, body } = await cuStatus(request, baseURL);
  expect(status, 'status stays HTTP 200').toBe(200);
  for (const field of NEW_FIELDS) {
    expect(Object.prototype.hasOwnProperty.call(body || {}, field), `status publishes ${field}`).toBe(true);
  }
  for (const field of DELETED_FIELDS) {
    expect(Object.prototype.hasOwnProperty.call(body || {}, field), `deleted field ${field} must not be published`).toBe(false);
  }
  expect(body.reason === null || typeof body.reason === 'string').toBe(true);
  expect(body.runtimeLock === null || typeof body.runtimeLock === 'object').toBe(true);
  expect(Array.isArray(body.runtimes)).toBe(true);
});

test('CU-B04 doctor 返回 HTTP200 {ok,checks,hostApp}，检查项为 {ok,detail}，缺授权时给 CU_PERMISSION_REQUIRED', async ({ request }) => {
  const { baseURL } = getBase();
  const { status, body } = await cuDoctor(request, baseURL);
  expect(status, 'doctor keeps HTTP 200 (it reports, it does not fail the request)').toBe(200);
  expect(body, 'doctor must return a JSON body').toBeTruthy();
  expect(typeof body.ok, 'doctor publishes ok').toBe('boolean');
  expect(body.hostApp && typeof body.hostApp === 'object', 'doctor publishes hostApp').toBeTruthy();
  for (const key of ['driver', 'runtime', 'accessibility', 'screenRecording', 'interactiveSession']) {
    const check = body.checks?.[key];
    expect(check, `doctor.checks.${key} 应存在`).toBeTruthy();
    expect(check.ok === null || typeof check.ok === 'boolean', `checks.${key}.ok 为布尔或 null`).toBe(true);
    expect(typeof check.detail, `checks.${key}.detail 为字符串`).toBe('string');
  }
  if (body.ok === false) {
    expect(body.code, 'failing doctor names the contract code for missing permissions').toBe('CU_PERMISSION_REQUIRED');
  }
});

test('CU-B05 doctor 不得激活窗口或输入（反向）：调用前后前台应用与光标不变', async ({ request }) => {
  const { baseURL } = getBase();
  const frontBefore = await frontAppBaseline();
  const cursorBefore = await cursorBaseline();
  await cuDoctor(request, baseURL);
  await assertFrontUnchanged(frontBefore, 'doctor');
  await assertCursorUnchanged(cursorBefore, 'doctor');
});

function getBase() {
  const baseURL = process.env.BASE_URL;
  if (!baseURL) throw new EnvironmentBlocked('set BASE_URL to the isolated test instance');
  return { baseURL };
}
