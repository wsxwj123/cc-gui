#!/usr/bin/env node
// r234:自动起标题的兜底改走会话进程里命令行原生的起标题(generateSessionTitle),自建 `claude -p` 删除。
// 这里锁端点里的逻辑:
//   ① 素材取会话首条真实用户消息(readFirstRealUserText,判据同列表 firstPrompt),不取最近一条;
//   ② 斜杠命令开场取命令参数,纯命令无参数没有素材,路径开头的消息不当命令(titleMaterialOf);
//   ③ 时间预算守住接口约定的「最迟 15 秒内返回」(留 3 秒读盘);
//   ④ 同一会话进程上起标题失败过一次就不再在它上面调(上游 500 时调用取消不掉,会在进程里一直重试),
//      换了新进程才再试;同一会话冷却 10 分钟;同一会话的并发请求共用一次调用;
//   ⑤ 会话已有用户手改的标题时直接回空标题,不等、不调原生(源码顺序)。
// 端点的整条行为由 tests/acceptance/r234-title-native 用真命令行 + 本机假上游验。
//
// Run: node tests/unit/check-r234-title-native.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const home = mkdtempSync(join(tmpdir(), 'cgui-r234-'));
mkdirSync(join(home, '.claude'), { recursive: true });
process.env.HOME = home;        // 产品模块在加载时按家目录定路径,先隔离再 import
process.env.USERPROFILE = home;
const { readFirstRealUserText } = await import('../../server/services/session-reader.js');
const {
  titleMaterialOf, titleSlotOf, nativeSessionTitle, titleCoolingDown,
  TITLE_WAIT_NATIVE_MS, TITLE_NATIVE_TIMEOUT_MS, TITLE_FAIL_COOLDOWN_MS,
} = await import('../../server/routes/chat.js');

const line = (o) => JSON.stringify(o);
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}: ${e.message}`); }
};
// 假会话进程:字段只取 slotUsable 判据用到的几个;generateSessionTitle 由用例给。
const fakeSlot = (sessionId, gen) => ({
  sessionId, exitCode: null, pumpEnded: false, closing: false, input: { isClosed: () => false },
  query: { generateSessionTitle: gen },
});
const MATERIAL = '请帮我整理一下这份季度销售数据';
// 控制请求的限时计时器是 unref 的(后端里有 HTTP 服务撑着事件循环);单测进程里没有别的活动句柄,
// 不撑一下的话,等「一直不返回的调用」限时到之前进程就先退出了。
const keepAlive = setInterval(() => {}, 1000);

try {
  await check('② 普通消息原样(去首尾空白)', () => {
    assert.equal(titleMaterialOf('  请帮我整理一下季度销售数据  '), '请帮我整理一下季度销售数据');
    assert.equal(titleMaterialOf(''), '');
    assert.equal(titleMaterialOf(null), '');
  });
  await check('② `/name args` 取参数,纯 `/name` 没有素材', () => {
    assert.equal(titleMaterialOf('/review 修一下登录页的表单校验'), '修一下登录页的表单校验');
    assert.equal(titleMaterialOf('/plugin:cmd  多行\n参数'), '多行\n参数');
    assert.equal(titleMaterialOf('/review'), '');
  });
  await check('② 会话记录里的 <command-name> 包裹形态', () => {
    assert.equal(titleMaterialOf('<command-message>plan</command-message>\n<command-name>/plan</command-name>\n<command-args> 拆分导出模块 </command-args>'), '拆分导出模块');
    assert.equal(titleMaterialOf('<command-name>/clear</command-name>'), '', '包裹形态无参数');
  });
  await check('② 路径开头的消息不当命令', () => {
    assert.equal(titleMaterialOf('/Users/me/app/main.py 运行就报错'), '/Users/me/app/main.py 运行就报错');
  });

  const file = join(home, 'session.jsonl');
  await check('① 跳过元数据 / isMeta / 纯 tool_result,取首条真实消息而不是最近一条', async () => {
    writeFileSync(file, [
      line({ type: 'permission-mode', permissionMode: 'default' }),
      line({ type: 'user', isMeta: true, message: { role: 'user', content: 'Continue from where you left off.' } }),
      line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } }),
      line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: MATERIAL }] } }),
      line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] } }),
      line({ type: 'user', message: { role: 'user', content: '继续' } }),
    ].join('\n') + '\n');
    assert.equal(await readFirstRealUserText(file), MATERIAL);
  });
  await check('① compact 续接的占位文字不当素材', async () => {
    writeFileSync(file, `${line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation.' } })}\n`);
    assert.equal(await readFirstRealUserText(file), '');
  });
  await check('① 文件不存在回空串,不抛错', async () => {
    assert.equal(await readFirstRealUserText(join(home, 'missing.jsonl')), '');
  });
  await check('③ 等原生 + 原生起标题限时 ≤ 12 秒(留 3 秒读盘);失败冷却 10 分钟', () => {
    assert.ok(TITLE_WAIT_NATIVE_MS + TITLE_NATIVE_TIMEOUT_MS <= 12000, `${TITLE_WAIT_NATIVE_MS} + ${TITLE_NATIVE_TIMEOUT_MS}`);
    assert.equal(TITLE_FAIL_COOLDOWN_MS, 10 * 60 * 1000);
  });

  await check('④ 限时到(上游 500 时调用不返回):这个进程不再用,同一会话进入冷却;冷却过后同一进程仍不用,新进程才再试', async () => {
    const sid = 'r234-unit-a';
    let calls = 0;
    const hung = fakeSlot(sid, () => { calls += 1; return new Promise(() => {}); });
    assert.equal(titleSlotOf(sid, [hung]), hung, '前置:能用的进程');
    assert.equal(await nativeSessionTitle(hung, sid, MATERIAL, 50), '');
    assert.equal(calls, 1);
    assert.equal(titleSlotOf(sid, [hung]), null, '失败过的进程不再用');
    assert.equal(titleCoolingDown(sid), true, '同一会话冷却中');
    assert.equal(titleCoolingDown(sid, Date.now() + TITLE_FAIL_COOLDOWN_MS + 1), false, '冷却按时结束');
    let opts = null;
    const fresh = fakeSlot(sid, async (material, o) => { calls += 1; opts = o; return ' 季度销售数据整理 '; });
    assert.equal(titleSlotOf(sid, [hung, fresh]), fresh, '换了新进程才再试');
    assert.equal(await nativeSessionTitle(fresh, sid, MATERIAL, 50), '季度销售数据整理');
    assert.deepEqual(opts, { persist: true }, '标题由命令行写进会话记录');
    assert.equal(calls, 2);
    assert.equal(titleSlotOf(sid, [fresh]), fresh, '成功的进程照常可用');
  });
  await check('④ 返回 null(素材太短)、报错、开发包没有这个方法,都算失败', async () => {
    for (const [i, slot] of [
      fakeSlot('r234-unit-b0', async () => null),
      fakeSlot('r234-unit-b1', async () => { throw new Error('Query closed before response received'); }),
      { ...fakeSlot('r234-unit-b2', null), query: {} },
    ].entries()) {
      assert.equal(await nativeSessionTitle(slot, slot.sessionId, MATERIAL, 50), '', `第 ${i} 种`);
      assert.equal(titleSlotOf(slot.sessionId, [slot]), null, `第 ${i} 种:进程不再用`);
      assert.equal(titleCoolingDown(slot.sessionId), true, `第 ${i} 种:会话冷却`);
    }
  });
  await check('④ 同一会话的并发请求共用一次调用', async () => {
    let calls = 0;
    const slot = fakeSlot('r234-unit-c', () => { calls += 1; return new Promise((r) => setTimeout(() => r('并发标题'), 30)); });
    const [a, b] = await Promise.all([nativeSessionTitle(slot, 'r234-unit-c', MATERIAL, 500), nativeSessionTitle(slot, 'R234-UNIT-C', MATERIAL, 500)]);
    assert.deepEqual([a, b, calls], ['并发标题', '并发标题', 1]);
  });
  await check('⑤ 已有手改标题:先用 readSessionTitles 读标题行,custom-title 在等待与调原生之前就回空标题', () => {
    const src = readFileSync(join(root, 'server/routes/chat.js'), 'utf8');
    const at = src.indexOf("router.post('/chat/title'");
    const body = src.slice(at, src.indexOf('\n});\n', at));
    const iRead = body.indexOf('const seen = file ? await readSessionTitles(file) : null;');
    const iCustom = body.indexOf("if (seen?.customTitle) return res.json({ title: '' });");
    assert.ok(iRead > 0 && iCustom > iRead, '先读标题行,再判手改标题');
    assert.ok(iCustom < body.indexOf('await waitForAiTitle(') && iCustom < body.indexOf('await nativeSessionTitle('), '手改标题的判断必须在等待与调原生之前');
  });
} finally {
  clearInterval(keepAlive);
  rmSync(home, { recursive: true, force: true });
}

console.log(failed ? `✗ check-r234-title-native: ${failed} 项失败` : '✓ check-r234-title-native: 素材 / 斜杠命令取参数 / 时间预算 / 失败进程不再调 / 手改标题短路 全部通过');
process.exit(failed ? 1 : 0);
