#!/usr/bin/env node
// r223:排队栏并入说明与挡住原因的源码守卫(ChatInput.jsx)。
//   1. STEER_WAIT_NOTE 按现在的行为说:⚡ / Cmd+Enter 交出的消息由命令行在下一个工具调用处并入当前这一轮;这一轮结束前没读到的,
//      命令行在这一轮结束后接着单独处理(排在普通排队消息之前)。不再说「转为待处理」(页面不再把它改成复核条目)。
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

console.log(`check-r223-chatinput-notes: ${checks} 项全部通过`);
