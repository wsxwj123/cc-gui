// check-r217-history:server/routes/session-history.js 的 trim、trim-before-tool 改走命令行原生回退(r217 S6;接口 3.1、3.6)。
// node tests/unit/check-r217-history.mjs
// ①源码守卫:原生回退的预览与提交路径里没有任何会话文件写调用,也不经 runWithHistoryBackup / applyHistoryOp;
//   被取代的自建部分(附带前缀截断、按编号截断与改写、「本来就不在」文件证明、trim-before-tool 截断)已删。
// ②参数校验(接口 3.1.1):seenUuids、probe 的格式与检查顺序;prevPromptUuid 照旧校验但不进 params;probe 不进 params。
// ③改写或复制整份记录的三个操作标了回退点拦截,trim 两个操作没有改写计算。
// 接口行为(预览、提交、拒绝分类、回退点文件)由验收 r217-native-rollback 的 A4–A11 覆盖。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r217-history-')));
process.env.HOME = home; process.env.USERPROFILE = home; process.env.CGUI_DISABLE_FILE_WATCHER = '1';
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_')) delete process.env[k];
const SRC = fs.readFileSync(path.join(ROOT, 'server/routes/session-history.js'), 'utf8');
const h = await import('../../server/routes/session-history.js');
const probeModule = await import('../../server/services/rewind-probe.js');

const results = [];
function check(name, fn) {
  try { fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 3).join('\n       ')}`); }
}
// 取一个顶层函数的源码(从 `async function 名(` 或 `function 名(` 到下一个顶层声明之前)
function fnSource(name) {
  const m = new RegExp(`^(async )?function ${name}\\(`, 'm').exec(SRC);
  assert.ok(m, `找不到函数 ${name}`);
  const rest = SRC.slice(m.index + 1);
  const next = rest.search(/^(async function |function |const |let |export |router\.|for \()/m);
  return SRC.slice(m.index, next < 0 ? SRC.length : m.index + 1 + next);
}

console.log('[①源码守卫]');
const NATIVE_FNS = ['planRewind', 'probeRewind', 'settleAbsent', 'dropStaleRewindPoint', 'recheckAfterClose', 'createRewindPreview', 'runRewindSubmitLocked'];
const WRITE_CALLS = ['writeJsonlAtomic', 'writeFile(', 'appendFile', 'rename(', 'writeHistoryBackup', 'runWithHistoryBackup', 'applyHistoryOp', 'repairSessionFileGuarded', 'copyFile', 'truncate('];
check('原生回退的预览与提交路径里没有会话文件写调用、不写备份、不经改写计算', () => {
  for (const name of NATIVE_FNS) {
    const body = fnSource(name);
    for (const call of WRITE_CALLS) assert.ok(!body.includes(call), `${name} 里出现了 ${call}`);
  }
});
check('提交入口:原生回退的两个操作在 runSubmitLocked 开头就分流,不会走到写备份与改写', () => {
  const body = fnSource('runSubmitLocked');
  const at = body.indexOf('if (def.native) return runRewindSubmitLocked(entry);');
  assert.ok(at > 0, '缺分流');
  for (const call of ['versionOf(raw) !== entry.baseVersion', 'closePersistentForSession', 'applyHistoryOp', 'runWithHistoryBackup']) {
    assert.ok(body.indexOf(call) > at, `${call} 应在分流之后`);
  }
  assert.ok(!body.includes('markMessageWithdrawn'), '旧的「本来就不在」分支应已删');
});
check('被取代的自建部分已删(附带前缀、按编号截断、本来就不在的文件证明、标题接回、trim-before-tool 截断)', () => {
  for (const gone of ['trimPrefixStart', 'trimCutResult', 'trimByUuid', 'sessionTitleLinesAfter', 'trimJsonlBeforeTool', 'isEnqueueRecord', 'prevPromptUuid ?']) {
    assert.ok(!SRC.includes(gone), `还有 ${gone}`);
  }
});
check('回退点只经 rewind-points 写删;会话记录的读取只读', () => {
  assert.ok(fnSource('runRewindSubmitLocked').includes('writeRewindPoint('));
  assert.ok(fnSource('dropStaleRewindPoint').includes('deleteRewindPoint('));
});

console.log('[②参数校验(接口 3.1.1)]');
const u = '6f1c2b8e-1d3a-4c5e-9f00-112233445566';
const E = {
  SEEN: 'seenUuids 必须是 1 到 500 个编号的数组,每个是 1 到 128 位字母、数字、_ 或 -',
  PROBE: 'probe 必须是布尔值',
  PREV: 'prevPromptUuid 必须是 1 到 128 位字母、数字、_ 或 -',
};
check('trim:seenUuids 非数组 / 空 / 501 个 / 元素格式错 → 文案;500 个、1 个、null 放行', () => {
  for (const bad of ['x', [], Array.from({ length: 501 }, () => u), ['bad id!'], [123], ['a'.repeat(129)]]) {
    assert.deepEqual(h.parseHistoryParams('trim', { uuid: u, seenUuids: bad }), { ok: false, error: E.SEEN });
  }
  for (const okv of [Array.from({ length: 500 }, () => u), [u], null, undefined]) {
    assert.equal(h.parseHistoryParams('trim', { uuid: u, seenUuids: okv }).ok, true);
  }
});
check('trim:probe 非布尔 → 文案;null / false / true 放行;检查顺序 prevPromptUuid → seenUuids → probe', () => {
  for (const bad of ['true', 1, {}]) assert.deepEqual(h.parseHistoryParams('trim', { uuid: u, probe: bad }), { ok: false, error: E.PROBE });
  for (const okv of [null, false, true]) assert.equal(h.parseHistoryParams('trim', { uuid: u, probe: okv }).ok, true);
  assert.deepEqual(h.parseHistoryParams('trim', { uuid: u, seenUuids: 'x', probe: 'x' }), { ok: false, error: E.SEEN });
  assert.deepEqual(h.parseHistoryParams('trim', { uuid: u, prevPromptUuid: 'bad id!', seenUuids: 'x' }), { ok: false, error: E.PREV });
});
check('trim:params 只有锚点与 seenUuids(prevPromptUuid 校验格式但不进 params,probe 单独给出);时间锚点规范成 ISO', () => {
  assert.deepEqual(h.parseHistoryParams('trim', { uuid: ` ${u} `, prevPromptUuid: u, probe: true, seenUuids: [u] }), { ok: true, params: { uuid: u, seenUuids: [u] }, probe: true });
  assert.deepEqual(h.parseHistoryParams('trim', { uuid: u }), { ok: true, params: { uuid: u }, probe: false });
  assert.deepEqual(h.parseHistoryParams('trim', { fromTimestamp: '2026-11-28T09:00:00Z' }), { ok: true, params: { fromTimestamp: '2026-11-28T09:00:00.000Z' }, probe: false });
  assert.deepEqual(h.parseHistoryParams('trim', { fromTimestamp: '2026-11-28T09:00:00Z', prevPromptUuid: u }), { ok: false, error: 'prevPromptUuid 只能与 uuid 一起给' });
});
check('trim-before-tool:toolUseId 必填照旧;seenUuids、probe 同样校验', () => {
  assert.deepEqual(h.parseHistoryParams('trim-before-tool', {}), { ok: false, error: 'toolUseId 必填' });
  assert.deepEqual(h.parseHistoryParams('trim-before-tool', { toolUseId: 'toolu_1', seenUuids: 'x' }), { ok: false, error: E.SEEN });
  assert.deepEqual(h.parseHistoryParams('trim-before-tool', { toolUseId: 'toolu_1', probe: 'x' }), { ok: false, error: E.PROBE });
  assert.deepEqual(h.parseHistoryParams('trim-before-tool', { toolUseId: 'toolu_1', seenUuids: [u], probe: true }), { ok: true, params: { toolUseId: 'toolu_1', seenUuids: [u] }, probe: true });
});

console.log('[③操作表]');
check('trim、trim-before-tool 没有改写计算:applyHistoryOp 直接拒绝,不产出新内容', () => {
  for (const op of ['trim', 'trim-before-tool']) {
    const r = h.applyHistoryOp(op, '{"type":"user","uuid":"x"}\n', { uuid: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.newContent, undefined);
  }
});
check('改写或复制整份记录的三个操作标了回退点拦截,统一入口在参数校验之后、读计划之前查', () => {
  for (const op of ["'strip-thinking'", "'compact-segment'", "'repair-official-compat'"]) {
    const at = SRC.indexOf(`  ${op}: {`);
    assert.ok(at > 0 && SRC.slice(at, at + 200).includes('rewritesWholeRecord: true'), op);
  }
  const body = fnSource('handleHistoryOp');
  const parsed = body.indexOf('parseHistoryParams(opName, body)');
  const pending = body.indexOf('def.rewritesWholeRecord && await liveRewindPointOf(');
  const preview = body.indexOf('createPreview(');
  assert.ok(parsed > 0 && pending > parsed && preview > pending, '顺序应为 参数校验 → 回退点拦截 → 预览 / 提交');
});

console.log('[④校验进程限流(安全审计)]');
check('配额先查:预览先查待提交预览配额、再起校验(写入前再查一次);trim 与 trim-before-tool 都走这条预览', () => {
  const pv = fnSource('createRewindPreview');
  const quota = pv.indexOf('previewBucketCount(');
  const launch = pv.indexOf('probeRewind(');
  assert.ok(quota > 0 && launch > quota, '配额检查必须在起校验之前');
  assert.ok(pv.lastIndexOf('previewBucketCount(') > launch, '写入前仍要再查一次配额');
  for (const op of ['trim', 'trim-before-tool']) assert.match(SRC, new RegExp(`'?${op}'?: \\{\\n\\s+native: true,`), `${op} 应走原生回退预览`);
  assert.ok(fnSource('createPreview').includes('if (def.native) return createRewindPreview({ op, sid, projectHash, principal, params, probe, signal });'));
});
check('校验都经闸门(上限 2、同参合并);没有名额回 503 SESSION_PREVIEW_BUSY;提交排队等名额;预览的连接断开传给校验', () => {
  const pr = fnSource('probeRewind');
  assert.ok(pr.includes('probeGate.probe(') && !pr.includes('runRewindProbe('), '校验必须经闸门起');
  assert.ok(pr.includes('JSON.stringify([sid, plan.forkAtUuid, plan.dropsTurnUuid ?? null, version])'), '合并键 = 会话、回退点、要丢弃的提问、文件版本');
  assert.doesNotMatch(SRC, /const PROBE_RUNNING_MAX\b/, '上限只在 rewind-probe.js 定义一处'); assert.equal(probeModule.PROBE_RUNNING_MAX, 2);
  assert.match(SRC, /import \{ createProbeGate, PROBE_RUNNING_MAX \} from '\.\.\/services\/rewind-probe\.js';/); assert.match(SRC, /createProbeGate\(\{ max: PROBE_RUNNING_MAX \}\)/);
  assert.match(SRC, /const probeBusyFailure = \(\) => \(\{ ok: false, status: 503, code: SESSION_PREVIEW_BUSY, error: '同时在核对的回退太多,请稍后再试' \}\);/);
  assert.ok(fnSource('runRewindSubmitLocked').includes('waitMs: PROBE_SLOT_WAIT_MS'), '提交里的校验排队等名额');
  const route = fnSource('handleHistoryOp');
  assert.ok(route.includes("res.once('close', onClose)") && route.includes('!res.writableEnded') && route.includes('signal: disconnected.signal'), '预览的连接断开要传给校验');
});

fs.rmSync(home, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
