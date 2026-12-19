// CU-* suite helper layer (new interface after r250).
//
// 旧引擎的 MCP stdio 客户端（经 /status 的 mcpPath/nodePath 启动 mcp-server.js）、旧错误信封与
// 旧工具面（screenshot/window_list/left_click 等）已被 cua-driver 内置方案取代，相关辅助已删除。
// 保留的只有对外 HTTP 观测（/status、/doctor）与 OS 级只读探针（前台应用、光标位置）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fb from '../../first-batch-20260910/helpers/runtime.mjs';

export const EnvironmentBlocked = fb.EnvironmentBlocked;
export const uniqueId = fb.uniqueId;

export const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function suitePath(...parts) {
  return path.join(suiteDir, ...parts);
}

export const FLAG_INPUT = 'CU_ALLOW_INPUT';
export const FLAG_SCREEN = 'CU_ALLOW_SCREEN_READ';
export const FLAG_FOREGROUND = 'CU_ALLOW_FOREGROUND';
export const FLAG_FIXTURE = 'CU_ALLOW_FIXTURE';

export function requireFlag(flag, why) {
  if (process.env[flag] !== '1') {
    throw new EnvironmentBlocked(`${flag}=1 is required: ${why}`);
  }
}

/** BASE_URL guard (loopback only, 6677/6689 refused) reused from the first-batch layer. */
export function getCuRuntime() {
  const base = fb.getRuntime({ requireManifest: false });
  return {
    baseURL: base.baseURL,
    worktree: base.worktree,
    screenRead: process.env[FLAG_SCREEN] === '1',
    input: process.env[FLAG_INPUT] === '1',
    fixtureLaunch: process.env[FLAG_FIXTURE] === '1',
  };
}

// ---------------------------------------------------------------------------
// HTTP surface
// ---------------------------------------------------------------------------

export async function jsonBody(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { __nonJsonBody__: text.slice(0, 200) };
  }
}

export async function cuStatus(request, baseURL) {
  const response = await request.get(`${baseURL}/api/computer-use/status`, { failOnStatusCode: false });
  return { status: response.status(), body: await jsonBody(response) };
}

export async function cuDoctor(request, baseURL) {
  const response = await request.post(`${baseURL}/api/computer-use/doctor`, {
    data: {},
    failOnStatusCode: false,
  });
  return { status: response.status(), body: await jsonBody(response) };
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Independent OS oracles (not part of the product)
// ---------------------------------------------------------------------------

/** Frontmost application name, straight from the window server. Never steals focus. */
export function frontAppOracle() {
  try {
    const asn = execFileSync('lsappinfo', ['front'], { encoding: 'utf8' }).trim();
    const line = execFileSync('lsappinfo', ['info', '-only', 'name', asn], { encoding: 'utf8' });
    const match = /"LSDisplayName"="([^"]+)"/.exec(line) || /"name"="([^"]+)"/.exec(line);
    return match ? match[1] : line.trim();
  } catch (error) {
    throw new EnvironmentBlocked(`lsappinfo oracle unavailable: ${error.message}`);
  }
}

/** Real pointer position in screen points, via CoreGraphics. Read-only, no permission prompt. */
export function cursorOracle() {
  const source = suitePath('.artifacts', 'cursor-probe.swift');
  const binary = suitePath('.artifacts', 'cursor-probe');
  let out;
  try {
    if (!fs.existsSync(source)) {
      fs.mkdirSync(path.dirname(source), { recursive: true });
      fs.writeFileSync(
        source,
        'import CoreGraphics\nif let e = CGEvent(source: nil) { print("\\(e.location.x),\\(e.location.y)") }\n',
      );
    }
    if (!fs.existsSync(binary)) execFileSync('swiftc', ['-O', source, '-o', binary], { encoding: 'utf8' });
    out = execFileSync(binary, { encoding: 'utf8' }).trim();
  } catch (error) {
    // 编译不可用时退回解释执行（慢但可用），仍失败才算环境缺失。
    try {
      out = execFileSync('swift', [source], { encoding: 'utf8' }).trim();
    } catch (fallbackError) {
      throw new EnvironmentBlocked(`cursor oracle unavailable: ${error.message} / ${fallbackError.message}`);
    }
  }
  const [x, y] = out.split(',').map(Number);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new EnvironmentBlocked(`cursor oracle produced "${out}"`);
  return { x, y };
}

export function sameCursor(a, b) {
  return Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5;
}

export async function cursorBaseline({ samples = 4, gapMs = 300 } = {}) {
  let last = cursorOracle();
  for (let index = 0; index < samples; index += 1) {
    await sleep(gapMs);
    const now = cursorOracle();
    if (sameCursor(now, last)) return last;
    last = now;
  }
  throw new EnvironmentBlocked('the pointer kept moving while the baseline was sampled; re-run while idle');
}

export async function frontAppBaseline({ samples = 4, gapMs = 400 } = {}) {
  let last = frontAppOracle();
  for (let index = 0; index < samples; index += 1) {
    await sleep(gapMs);
    const now = frontAppOracle();
    if (now === last) return last;
    last = now;
  }
  throw new EnvironmentBlocked('the front app kept changing while the baseline was sampled; re-run while the desktop is idle');
}

export async function assertFrontUnchanged(baseline, label) {
  const first = frontAppOracle();
  if (first === baseline) return;
  await sleep(400);
  const second = frontAppOracle();
  if (second === baseline) return; // switched away and came back: operator noise
  if (second !== first) {
    throw new EnvironmentBlocked(
      `${label}: the front app kept changing during the probe ("${first}" → "${second}"); re-run while idle`,
    );
  }
  expectFront(second, baseline, label);
}

function expectFront(actual, baseline, label) {
  if (actual !== baseline) {
    throw new Error(`${label} changed the front app from "${baseline}" to "${actual}" — the operator's desktop must not be touched`);
  }
}

export async function assertCursorUnchanged(baseline, label) {
  const first = cursorOracle();
  if (sameCursor(first, baseline)) return;
  await sleep(400);
  const second = cursorOracle();
  if (sameCursor(second, baseline)) return; // moved and came back: operator noise
  if (!sameCursor(first, second)) {
    throw new EnvironmentBlocked(`${label}: the pointer was moving during the probe (operator activity); re-run while idle`);
  }
  if (!sameCursor(second, baseline)) {
    throw new Error(
      `${label} moved the real pointer away from (${Math.round(baseline.x)},${Math.round(baseline.y)})`,
    );
  }
}

/** Runs `body` and proves afterwards that the operator desktop (front app + pointer) is untouched. */
export async function withoutTouchingDesktop(label, body) {
  const front = await frontAppBaseline();
  const cursor = await cursorBaseline();
  const result = await body();
  await assertFrontUnchanged(front, label);
  await assertCursorUnchanged(cursor, label);
  return result;
}

export function requireScreenRead(what) {
  requireFlag(FLAG_SCREEN, `${what} reads display pixels, which include the operator desktop`);
}

export function requireForeground(what) {
  requireFlag(
    FLAG_FOREGROUND,
    `${what} would take the operator front app away (foreground:true); the suite refuses to run this by default`,
  );
}
