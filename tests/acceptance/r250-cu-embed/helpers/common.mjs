// r250 公共前置与核对工具。
import { expect } from '@playwright/test';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { MAIN_BASE, http, wsGrantToken, manifest, sleep, waitFor, readJson } from './backend.mjs';
import { cuRuntimeDir } from './fixtures.mjs';

export const api = (method, p, body, opts) => http(MAIN_BASE, method, p, body, opts);

/** 清掉主实例上的电脑操控状态(尽力而为,不掩盖后续断言)。 */
export async function resetMain() {
  await api('POST', '/computer-use/enable', { enabled: false }).catch(() => null);
  const st = await api('GET', '/computer-use/status');
  const grants = await api('GET', '/computer-use/grants').catch(() => null);
  if (grants?.body) {
    const apps = Array.isArray(grants.body.apps) ? grants.body.apps : Object.keys(grants.body.apps || {});
    for (const a of apps) await api('POST', '/computer-use/grants', { bundleId: typeof a === 'string' ? a : a.bundleId, granted: false }).catch(() => null);
    for (const s of grants.body.sessionGrants || []) for (const it of s.items || []) await api('DELETE', `/computer-use/session-grants/${encodeURIComponent(s.sessionId)}/${encodeURIComponent(it.itemId)}`).catch(() => null);
    for (const b of [{ screenScope: false }, { clipboard: false }, { browserProfile: false }, { foreground: { granted: false } }]) await api('POST', '/computer-use/grants', b).catch(() => null);
  }
  return st;
}

export async function enableMain() {
  const r = await api('POST', '/computer-use/enable', { enabled: true });
  expect(r.status, `前置:启用电脑操控应 200,实际 ${r.status} ${r.text.slice(0, 200)}`).toBe(200);
  expect(r.body?.enabled, '启用返回 enabled:true').toBe(true);
}

export const T = {
  grantTokenHeader: 'x-cgui-grant-token',
  accessTokenHeader: 'X-CGUI-CU-Access',
};
export async function mainToken() { return wsGrantToken(MAIN_BASE); }
export function mainCuDir() { return cuRuntimeDir(); }
export function grantsFile() { return `${cuRuntimeDir()}/grants.json`; }
export function stateFile() { return `${cuRuntimeDir()}/state.json`; }
export function lockFile() { return `${cuRuntimeDir()}/lock`; }
export const shortId = (sid) => crypto.createHash('sha256').update(String(sid)).digest('hex').slice(0, 12);

export function expectError(r, status, code, text) {
  expect(r.status, `应 HTTP ${status},实际 ${r.status} ${r.text.slice(0, 240)}`).toBe(status);
  expect(r.body?.code, `错误码应为 ${code}:${r.text.slice(0, 240)}`).toBe(code);
  if (text !== undefined) expect(r.body?.error, `错误文案`).toBe(text);
}
export function expectFileMode(file, mode) {
  expect(fs.existsSync(file), `${file} 应存在`).toBe(true);
  expect(fs.statSync(file).mode & 0o777, `${file} 权限应为 ${mode.toString(8)}`).toBe(mode);
}
export async function waitGrantFlag(fn, ms = 8_000) { return waitFor(async () => { const b = (await api('GET', '/computer-use/grants')).body; return fn(b) ? b : null; }, ms, 150); }
export function lastSessionSpawn(root, cwd) {
  const f = `${root}/home/fake-claude/spawn.jsonl`;
  let lines = [];
  try { lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* */ }
  return lines.filter((r) => r.kind === 'session' && r.cwd === cwd).pop() || null;
}
export { manifest, sleep };
