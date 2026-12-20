#!/usr/bin/env node
// r249-20:未信任工作区发送后弹「信任此工作区？」框等用户选择期间输入框显示停止键。
// 这时还没有命令行进程在跑;点停止应等同取消这次发送并收起信任框(原文放回输入框走既有 403 收尾)。
// 运行:node tests/unit/check-r249-20-trust-stop.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const wt = await import('../../client/src/utils/workspaceTrust.js');

let pass = 0;
const fails = [];
function check(name, fn) {
  try { fn(); pass++; console.log(`  ok  ${name}`); }
  catch (e) { fails.push(name); console.log(`  FAIL ${name}\n       ${String(e?.message || e).split('\n').slice(0, 6).join('\n       ')}`); }
}

console.log('\nr249-20 取消信任弹框的接口');

check('T1 未登记关闭者时 cancelWorkspaceTrustPrompt 返回 false(不影响既有停止链路)', () => {
  assert.equal(typeof wt.cancelWorkspaceTrustPrompt, 'function', '须导出 cancelWorkspaceTrustPrompt');
  assert.equal(typeof wt.registerTrustDialogCloser, 'function', '须导出 registerTrustDialogCloser');
  assert.equal(wt.cancelWorkspaceTrustPrompt(), false);
});

check('T2 登记关闭者:取消时调用它并透传 true;退订后恢复 false', () => {
  let calls = 0;
  const off = wt.registerTrustDialogCloser(() => { calls += 1; return true; });
  assert.equal(wt.cancelWorkspaceTrustPrompt(), true);
  assert.equal(calls, 1);
  assert.equal(wt.cancelWorkspaceTrustPrompt(), true);
  assert.equal(calls, 2);
  off();
  assert.equal(wt.cancelWorkspaceTrustPrompt(), false);
  assert.equal(calls, 2, '退订后不再调用');
});

check('T3 没有打开的弹框或正在写入时关闭者返回 false,取消也返回 false;关闭者抛错按 false', () => {
  let off = wt.registerTrustDialogCloser(() => false);
  assert.equal(wt.cancelWorkspaceTrustPrompt(), false);
  off();
  off = wt.registerTrustDialogCloser(() => { throw new Error('boom'); });
  assert.equal(wt.cancelWorkspaceTrustPrompt(), false);
  off();
  assert.equal(wt.cancelWorkspaceTrustPrompt(), false);
});

console.log('\n接线:弹框登记可取消;停止键先取消信任框');

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

check('T4 WorkspaceTrustDialog 登记关闭者:等待选择(非 busy)时 close(false) 并返回 true;busy/无弹框返回 false', () => {
  const src = read('client/src/components/WorkspaceTrustDialog.jsx');
  assert.match(src, /import\s*\{[^}]*\bregisterTrustDialogCloser\b[^}]*\}\s*from\s*'\.\.\/utils\/workspaceTrust'/, '弹框须引入 registerTrustDialogCloser');
  assert.match(src, /const stateRef = useRef\(null\);/, '用 ref 记住当前弹框状态供同步判定');
  assert.match(src, /const closer = \(\) => \{\s*\n\s*const s = stateRef\.current;\s*\n\s*if \(!s \|\| s\.busy\) return false;\s*\n\s*close\(false\);\s*\n\s*return true;\s*\n\s*\};/, 'closer:无弹框或 busy 返回 false,否则 close(false) 返回 true');
  assert.match(src, /return registerTrustDialogCloser\(closer\);/, '挂载时登记、卸载时退订');
});

check('T5 App.handleStop 先取消等待中的信任框并复位停止中,再走原停止链路', () => {
  const app = read('client/src/App.jsx');
  assert.match(app, /import\s*\{[^}]*\bcancelWorkspaceTrustPrompt\b[^}]*\}\s*from\s*'\.\/utils\/workspaceTrust'/, 'App 须引入 cancelWorkspaceTrustPrompt');
  const at = app.indexOf('const handleStop = useCallback(() => {');
  assert.ok(at > 0, '找不到 handleStop');
  const body = app.slice(at, app.indexOf('stopCurrentTurn(true);', at));
  const cancelAt = body.indexOf('if (cancelWorkspaceTrustPrompt()) { setStopping(false); return; }');
  assert.ok(cancelAt >= 0, 'handleStop 须先判断取消信任框并复位 stopping');
  assert.ok(cancelAt < body.indexOf('const preStart = preStartStopRef.current;'), '取消判断须在原 preStart 停止记号之前');
  assert.ok(!body.slice(0, cancelAt).includes('setStopping(true)'), '取消路径不得先把停止中置真');
});

console.log(`\ncheck-r249-20-trust-stop: ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
