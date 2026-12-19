// Disposable test window for the CU-* UI suite.
//
// The operator authorised input *only* against a window this suite creates. So:
//   * `open -g -n -a TextEdit <file>` — `-g` keeps it out of the front (no focus steal), `-n` starts a
//     **separate** process so the operator's own TextEdit documents are never touched;
//   * teardown kills that pid only (`SIGKILL`, so no save sheet can appear) and removes the file.
//
// 旧引擎的 window_list 目标解析与 AX 读回 oracle 已随 r250 删除，本文件只保留夹具窗口的生命周期。
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EnvironmentBlocked, suitePath } from './cu-mcp.mjs';

export const FIXTURE_BUNDLE_ID = 'com.apple.TextEdit';
export const FIXTURE_APP_PATH = '/System/Applications/TextEdit.app';

const stateFile = suitePath('.artifacts', 'cu-fixture.json');
const filePrefix = 'cu-batch-fixture-';

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return null;
  }
}

function writeState(state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function textEditPids() {
  const out = spawnSync('pgrep', ['-x', 'TextEdit'], { encoding: 'utf8' });
  return String(out.stdout || '')
    .split('\n')
    .map(line => Number(line.trim()))
    .filter(Boolean);
}

export function fixtureAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates (or reuses) the disposable window. Requires CU_ALLOW_FIXTURE=1: it opens an application
 * window on the operator's machine, which is a precondition the operator must opt into.
 */
export function ensureFixture() {
  if (process.env.CU_ALLOW_FIXTURE !== '1') {
    throw new EnvironmentBlocked(
      'CU_ALLOW_FIXTURE=1 is required: this case needs the disposable TextEdit window ' +
        '(open -g -n -a TextEdit, killed again by global teardown)',
    );
  }
  const state = readState();
  if (state?.pid && fixtureAlive(state.pid) && fs.existsSync(state.file)) return state;

  const before = new Set(textEditPids());
  const file = path.join('/tmp', `${filePrefix}${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}.txt`);
  fs.writeFileSync(file, '');
  execFileSync('open', ['-g', '-n', '-a', FIXTURE_APP_PATH, file], { encoding: 'utf8' });

  const deadline = Date.now() + 10_000;
  let pid = null;
  while (Date.now() < deadline && !pid) {
    pid = textEditPids().find(candidate => !before.has(candidate)) || null;
    if (!pid) sleepSync(300);
  }
  if (!pid) throw new EnvironmentBlocked('could not identify the pid of the disposable TextEdit instance');
  const next = { pid, file, title: path.basename(file), createdAt: new Date().toISOString() };
  writeState(next);
  return next;
}

/** Kills only the disposable instance; the operator's TextEdit (other pids) is never touched. */
export function disposeFixture() {
  const state = readState();
  if (!state?.pid) return;
  try {
    process.kill(state.pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
  try {
    fs.rmSync(state.file, { force: true });
  } catch {
    /* nothing to remove */
  }
  try {
    fs.rmSync(stateFile, { force: true });
  } catch {
    /* nothing to remove */
  }
}
