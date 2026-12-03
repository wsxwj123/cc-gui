#!/usr/bin/env node
// r223:排队栏并入说明与挡住原因的源码守卫(ChatInput.jsx)。
//   1. STEER_WAIT_NOTE 按现在的行为说:⚡ / Cmd+Enter 交出的消息由命令行在下一个工具调用处并入当前这一轮;这一轮结束前没读到的,
//      命令行在这一轮结束后接着单独处理(排在普通排队消息之前)。不再说「转为待处理」(页面不再把它改成复核条目)。
//   2. 删旧并入代码后的残留(steerLanded、unknown 挡住原因、isSteered 注释)不回来。
// node tests/unit/check-r223-chatinput-notes.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../../client/src/components/ChatInput.jsx', import.meta.url), 'utf8');
let checks = 0;
const m = src.match(/^const STEER_WAIT_NOTE = '([^']*)';$/m);
assert.ok(m, '找到 STEER_WAIT_NOTE'); checks++;
const note = m[1];
assert.ok(!note.includes('转为待处理') && !src.includes('转为待处理'), '不再出现「转为待处理」'); checks++;
assert.ok(note.includes('下一个工具调用处读到它'), '说明并入时点:下一个工具调用处'); checks++;
assert.ok(note.includes('这一轮结束后') && note.includes('单独处理') && note.includes('排在普通排队消息之前'), '说明这一轮结束前没读到的去向'); checks++;
assert.ok(!note.includes('取回或删除'), '并入条目不能取回或删除,不再这样说'); checks++;

// 2. 删旧并入代码后的残留:steerLanded 没有调用方,已删;旧 unknown 态加载时已转复核、运行中不再产生,挡住原因与 ⚡ 说明里的
//    unknown 分支已删(accepted 分支保留:没有合格 steerId 的旧 accepted 条目加载后仍是 accepted);队列条注释不再提 isSteered。
const SQ = await import('../../client/src/utils/steerQueue.js');
assert.equal(SQ.steerLanded, undefined, 'steerLanded 已删'); checks++;
assert.equal(SQ.steerBlockReason([{ queueId: 'u', text: 'u', steerState: 'unknown' }]), 'none', '挡住原因不再有 unknown'); checks++;
const sqSrc = readFileSync(new URL('../../client/src/utils/steerQueue.js', import.meta.url), 'utf8');
assert.ok(!/return 'unknown'/.test(sqSrc), 'steerBlockReason 没有 unknown 分支'); checks++;
assert.ok(!src.includes("case 'unknown':"), '⚡ 说明没有 unknown 分支'); checks++;
assert.ok(!/\bisSteered\b/.test(src), 'ChatInput 不再提 isSteered'); checks++;

console.log(`check-r223-chatinput-notes: ${checks} 项全部通过`);
