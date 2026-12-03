#!/usr/bin/env node
// r223(接口 3.9.3、3.9.4):空输入框按 ↑、队列里没有可召回的条目时,只要有条目正交给命令行(delivery.state 'sending')、
// 撤回在途('withdrawing')或后台排空在途(steerState 'bg-sending'),就什么都不做(不翻输入历史)。
// 取 ChatInput.jsx 里那句判据的原文,注入真 import 的 isDelivered 求值,逐个状态核对;再钉住它在召回扫描之后、翻历史之前。
// node tests/unit/check-r223-arrowup-inflight.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isDelivered } from '../../client/src/utils/steerQueue.js';

const src = readFileSync(new URL('../../client/src/components/ChatInput.jsx', import.meta.url), 'utf8');
const tail = ')) { e.preventDefault(); return; }';
const head = 'if (queueItems.some(';
const end = src.indexOf(tail, src.indexOf("q?.steerState === 'bg-sending'"));
const start = src.lastIndexOf(head, end);
assert.ok(start > 0 && end > start, '找到 ↑ 不翻历史的那句判据');
const predicateText = src.slice(start + head.length, end);
const blocks = new Function('isDelivered', `return ${predicateText};`)(isDelivered);
assert.equal(typeof blocks, 'function', '判据是一个箭头函数');

const dv = (state) => ({ queueId: `d-${state}`, text: state, delivery: { uuid: '11111111-1111-4111-8111-111111111111', prev: [], mode: 'later', pid: null, at: 1, state } });
let checks = 0;
for (const state of ['sending', 'withdrawing']) { assert.equal(blocks(dv(state)), true, `${state}:↑ 什么都不做`); checks++; }
assert.equal(blocks({ queueId: 'b', text: 'b', steerState: 'bg-sending' }), true, 'bg-sending:↑ 什么都不做'); checks++;
for (const state of ['queued', 'steering', 'reconcile']) { assert.equal(blocks(dv(state)), false, `${state}:不挡翻历史`); checks++; }
for (const item of [{ queueId: 'p', text: 'p' }, { queueId: 'k', text: 'k', steerState: 'kept' }, null]) { assert.equal(blocks(item), false, '本地待发 / 保留不发 / 空:不挡'); checks++; }

// 位置:在 ↑ 召回扫描(onEditFromQueue)之后、输入历史导航(readHistory)之前,且在「空输入框按 ↑」那个分支里
const branch = src.indexOf("if (e.key === 'ArrowUp' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && text.trim() === '') {");
const recall = src.indexOf('onEditFromQueue(queueItems[lastIdx].queueId);', branch);
const history = src.indexOf('const history = readHistory();', branch);
assert.ok(branch > 0 && recall > branch && start > recall && history > end, '判据在召回扫描之后、翻历史之前');
checks++;

console.log(`check-r223-arrowup-inflight: ${checks} 项全部通过`);
