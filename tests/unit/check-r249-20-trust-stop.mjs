#!/usr/bin/env node
// r249-20:未信任工作区发送后弹「信任此工作区？」框等用户选择期间输入框显示停止键。
// 这时还没有命令行进程在跑;点停止应等同取消这次发送并收起信任框(原文放回输入框走既有 403 收尾)。
// 判据三态:'cancelled'(已按取消关闭) / 'busy'(正在写入信任记录,此时不关框也不留延迟停止记号) / 'none'。
// 运行:env -u CGUI_TAURI -u CGUI_ENABLE_LOCAL_ROUTES -u CGUI_DISABLE_FILE_WATCHER node tests/unit/check-r249-20-trust-stop.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const wt = await import('../../client/src/utils/workspaceTrust.js');
const tick = () => new Promise((r) => setTimeout(r, 0));

let pass = 0;
const fails = [];
async function check(name, fn) {
  try { await fn(); pass++; console.log(`  ok  ${name}`); }
  catch (e) { fails.push(name); console.log(`  FAIL ${name}\n       ${String(e?.message || e).split('\n').slice(0, 8).join('\n       ')}`); }
}

console.log('\nr249-20 取消信任弹框的接口(三态)');

await check('T1 未登记关闭者时 cancelWorkspaceTrustPrompt 返回 none(不影响既有停止链路)', () => {
  assert.equal(typeof wt.cancelWorkspaceTrustPrompt, 'function', '须导出 cancelWorkspaceTrustPrompt');
  assert.equal(typeof wt.registerTrustDialogCloser, 'function', '须导出 registerTrustDialogCloser');
  assert.equal(wt.cancelWorkspaceTrustPrompt(), 'none');
});

await check('T2 等待信任的发送期间:登记关闭者后取消透传 cancelled/busy/none;退订后恢复 none', async () => {
  // 让 resendAfterWorkspaceTrust 处于等信任弹框期间(sendWaiting 计数 > 0)
  let resolveOpener = null;
  const offOpen = wt.registerTrustDialogOpener(() => new Promise((r) => { resolveOpener = r; }));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ trusted: false }) });
  const first = { status: 403, clone: () => ({ json: async () => ({ code: 'WORKSPACE_NOT_TRUSTED', trust: { directory: '/w' } }) }), json: async () => ({ ok: false }) };
  let resent = 0;
  const p = wt.resendAfterWorkspaceTrust(first, '/w', async () => { resent += 1; return { status: 200 }; });
  await tick();
  try {
    assert.ok(resolveOpener, '弹框应已打开');
    let calls = 0;
    const off = wt.registerTrustDialogCloser(() => { calls += 1; return 'cancelled'; });
    assert.equal(wt.cancelWorkspaceTrustPrompt(), 'cancelled');
    assert.equal(calls, 1);
    off();
    let off2 = wt.registerTrustDialogCloser(() => 'busy');
    assert.equal(wt.cancelWorkspaceTrustPrompt(), 'busy');
    off2();
    off2 = wt.registerTrustDialogCloser(() => 'weird');
    assert.equal(wt.cancelWorkspaceTrustPrompt(), 'none', '未知返回值按 none');
    off2();
    off2 = wt.registerTrustDialogCloser(() => { throw new Error('boom'); });
    assert.equal(wt.cancelWorkspaceTrustPrompt(), 'none', '关闭者抛错按 none');
    off2();
    // 用户点了取消:按首次 403 收尾,不重发;等待结束后取消恢复 none
    resolveOpener(false);
    assert.equal(await p, first, '取消后原样返回首次 403 应答');
    assert.equal(resent, 0, '不得重发');
    assert.equal(wt.cancelWorkspaceTrustPrompt(), 'none', '等待结束后不再可取消');
  } finally {
    globalThis.fetch = origFetch;
    offOpen();
  }
});

await check('T3 非发送场景打开的信任框:停止键的取消接口返回 none(不误关)', async () => {
  let resolveOpener = null;
  const offOpen = wt.registerTrustDialogOpener(() => new Promise((r) => { resolveOpener = r; }));
  const offClose = wt.registerTrustDialogCloser(() => 'cancelled');
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ trusted: false }) });
  try {
    const p = wt.ensureWorkspaceTrusted('/other');
    await tick();
    assert.ok(resolveOpener, '弹框应已打开');
    assert.equal(wt.cancelWorkspaceTrustPrompt(), 'none', '不是等信任的重发,停止键不得关闭它');
    resolveOpener(true);
    assert.equal(await p, true);
  } finally {
    globalThis.fetch = origFetch;
    offClose();
    offOpen();
  }
});

console.log('\n接线:弹框同步维护状态;停止键先处理信任框');

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

await check('T4 WorkspaceTrustDialog:stateRef 同步写(不靠滞后 effect);closer 三态 close(false)', () => {
  const src = read('client/src/components/WorkspaceTrustDialog.jsx');
  assert.match(src, /import\s*\{[^}]*\bregisterTrustDialogCloser\b[^}]*\}\s*from\s*'\.\.\/utils\/workspaceTrust'/, '弹框须引入 registerTrustDialogCloser');
  assert.ok(!/useEffect\(\(\) => \{ stateRef\.current = state; \}, \[state\]\)/.test(src), '不得用滞后一帧的 effect 同步 stateRef');
  assert.match(src, /const putState = \(next\) => \{ stateRef\.current = next; setState\(next\); \};/, 'putState 同步写 ref 与 state');
  const closerAt = src.indexOf('const closer = () => {');
  assert.ok(closerAt > 0, '缺少 closer');
  const closer = src.slice(closerAt, src.indexOf('};', closerAt) + 2);
  assert.ok(closer.includes("if (!s) return 'none';"), '无弹框返回 none');
  assert.ok(closer.includes("if (s.busy) return 'busy';"), '写入中返回 busy');
  assert.ok(closer.includes('close(false);'), '等待选择时按取消关闭');
  assert.ok(closer.includes("return 'cancelled';"), '已取消返回 cancelled');
  assert.match(src, /useEffect\(\(\) => registerTrustDialogCloser\(closer\), \[\]\)/, '挂载时登记、卸载时退订');
  // onTrust 一进来就同步把 busy 写进 ref(不等渲染/effect),防止同帧 Esc/点停止按旧的 busy=false 取消正在写入的信任框
  const onTrustAt = src.indexOf('const onTrust = async () => {');
  const onTrustHead = src.slice(onTrustAt, src.indexOf('let r = null;', onTrustAt));
  assert.ok(onTrustHead.includes('busy: true'), 'onTrust 先同步写 busy:true');
  assert.ok(onTrustHead.includes('putState('), 'onTrust 经 putState 同步写 stateRef');
  // 写入失败/范围变化复位 busy 也须走 putState,否则 stateRef 会永久停在 busy:true(停止键之后一直被吞)
  const onTrustBody = src.slice(onTrustAt, src.indexOf('\n  };', onTrustAt));
  assert.equal((onTrustBody.match(/putState\(/g) || []).length >= 3, true, 'onTrust 的 busy 复位与错误态也经 putState 写 ref');
  assert.ok(!/setState\(\(s\) =>/.test(src), '组件内不得再有只改 state 不改 ref 的函数式 setState');
  // close 须同步清 ref,否则关闭后 closer 仍看到旧框
  const closeAt = src.indexOf('const close = (value) => {');
  assert.ok(closeAt > 0, '缺少 close');
  const closeBody = src.slice(closeAt, src.indexOf('\n  };', closeAt));
  assert.match(closeBody, /stateRef\.current\s*=\s*null\s*;/, 'close 同步置 stateRef.current = null');
  // 重复打开时先用 ref 结算旧框
  assert.match(src, /stateRef\.current\?\.resolve\(false\)\s*;/, 'open 时先同步结算旧框');
  // Esc 监听必须同步读 ref 的 busy,不能读渲染闭包里的 state.busy(同帧连按 Esc 会取消正在写入的信任框)
  const keyAt = src.indexOf('const onKey = (e) => {');
  assert.ok(keyAt > 0, '缺少 Esc 监听');
  const keyLine = src.slice(keyAt, src.indexOf('\n', keyAt));
  assert.ok(keyLine.includes('stateRef.current'), 'Esc 监听同步读 stateRef.current');
  assert.ok(!/!state\.busy/.test(keyLine), 'Esc 监听不得读渲染闭包里的 state.busy');
});

await check('T5 App.handleStop:无进程时可取消/写入中吞掉停止;不误关无关弹框;取消后不置停止中', () => {
  const app = read('client/src/App.jsx');
  assert.match(app, /import\s*\{[^}]*\bcancelWorkspaceTrustPrompt\b[^}]*\}\s*from\s*'\.\/utils\/workspaceTrust'/, 'App 须引入 cancelWorkspaceTrustPrompt');
  const at = app.indexOf('const handleStop = useCallback(() => {');
  assert.ok(at > 0, '找不到 handleStop');
  const body = app.slice(at, app.indexOf('stopCurrentTurn(true);', at));
  const trustAt = body.indexOf('const _trust = (!activeProcRef.current && !backgroundPid) ? cancelWorkspaceTrustPrompt() :');
  assert.ok(trustAt >= 0, '只在没有真实进程时询问信任框取消');
  assert.ok(trustAt < body.indexOf('const preStart = preStartStopRef.current;'), '须在原 preStart 停止记号之前');
  assert.ok(body.includes("if (_trust === 'cancelled') { setStopping(false); return; }"), '取消:复位停止中并返回');
  assert.ok(body.includes("if (_trust === 'busy') return;"), '写入中:吞掉本次停止,不记延迟停止记号');
  assert.ok(!body.slice(0, trustAt).includes('setStopping(true)'), '取消/忽略路径不得先把停止中置真');
  // 既有 r213 的 preStart 分支与 revert 到 stopCurrentTurn(true) 仍在
  assert.ok(body.includes('preStart.requested = true;'), '保留拿到进程号前的停止记号逻辑');
});

console.log(`\ncheck-r249-20-trust-stop: ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
