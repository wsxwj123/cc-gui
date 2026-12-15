#!/usr/bin/env node
// r234:自动起标题的兜底改走会话进程里命令行原生的起标题(generateSessionTitle),自建 `claude -p` 删除。
// 这里锁端点里的纯逻辑:
//   ① 素材取会话首条真实用户消息(readFirstRealUserText,判据同列表 firstPrompt),不取最近一条;
//   ② 斜杠命令开场取命令参数,纯命令无参数没有素材,路径开头的消息不当命令(titleMaterialOf);
//   ③ 时间预算守住接口约定的「最迟 15 秒内返回」,失败冷却 10 分钟。
// 端点的整条行为(先等原生、调原生、限时、失败冷却、没有会话进程)由 tests/acceptance/r234-title-native
// 用真命令行 + 本机假上游验。
//
// Run: node tests/unit/check-r234-title-native.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'cgui-r234-'));
mkdirSync(join(home, '.claude'), { recursive: true });
process.env.HOME = home;        // 产品模块在加载时按家目录定路径,先隔离再 import
process.env.USERPROFILE = home;
const { readFirstRealUserText } = await import('../../server/services/session-reader.js');
const { titleMaterialOf, TITLE_WAIT_NATIVE_MS, TITLE_NATIVE_TIMEOUT_MS, TITLE_FAIL_COOLDOWN_MS } = await import('../../server/routes/chat.js');

const line = (o) => JSON.stringify(o);
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}: ${e.message}`); }
};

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
      line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '请帮我整理一下这份季度销售数据' }] } }),
      line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] } }),
      line({ type: 'user', message: { role: 'user', content: '继续' } }),
    ].join('\n') + '\n');
    assert.equal(await readFirstRealUserText(file), '请帮我整理一下这份季度销售数据');
  });
  await check('① compact 续接的占位文字不当素材', async () => {
    writeFileSync(file, `${line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation.' } })}\n`);
    assert.equal(await readFirstRealUserText(file), '');
  });
  await check('① 文件不存在回空串,不抛错', async () => {
    assert.equal(await readFirstRealUserText(join(home, 'missing.jsonl')), '');
  });
  await check('③ 等原生 + 原生起标题限时 ≤ 14 秒(留 1 秒读盘);失败冷却 10 分钟', () => {
    assert.ok(TITLE_WAIT_NATIVE_MS + TITLE_NATIVE_TIMEOUT_MS <= 14000, `${TITLE_WAIT_NATIVE_MS} + ${TITLE_NATIVE_TIMEOUT_MS}`);
    assert.equal(TITLE_FAIL_COOLDOWN_MS, 10 * 60 * 1000);
  });
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log(failed ? `✗ check-r234-title-native: ${failed} 项失败` : '✓ check-r234-title-native: 素材取首条真实用户消息 / 斜杠命令取参数 / 时间预算 全部通过');
process.exit(failed ? 1 : 0);
