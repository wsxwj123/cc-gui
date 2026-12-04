#!/usr/bin/env node
// r223(接口 3.9.3、3.9.4):空输入框按 ↑、队列里没有可召回的条目时,只要有条目正交给命令行(delivery.state 'sending')、
// 撤回在途('withdrawing')或后台排空在途(steerState 'bg-sending'),就什么都不做(不翻输入历史)。
// 判据是 client/src/utils/steerQueue.js 的纯函数 blocksHistoryOnArrowUp,直接导入、按各种队列核对;
// 再读 ChatInput.jsx 的源码文字,钉住它在「空输入框按 ↑」分支里、召回扫描之后、翻历史之前调用这个函数(只比对文字,不执行源码)。
// node tests/unit/check-r223-arrowup-inflight.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { blocksHistoryOnArrowUp } from '../../client/src/utils/steerQueue.js';

let checks = 0;
const eq = (a, b, m) => { assert.equal(a, b, m); checks++; };
const dv = (state, mode = 'later') => ({ queueId: `d-${state}`, text: state, delivery: { uuid: '11111111-1111-4111-8111-111111111111', prev: [], mode, pid: null, at: 1, state } });
const plain = { queueId: 'p', text: 'p' };
const kept = { queueId: 'k', text: 'k', steerState: 'kept' };
const bg = { queueId: 'b', text: 'b', steerState: 'bg-sending' };

// ── 单条队列:逐个状态 ──
for (const state of ['sending', 'withdrawing']) eq(blocksHistoryOnArrowUp([dv(state)]), true, `${state}:↑ 什么都不做`);
eq(blocksHistoryOnArrowUp([dv('sending', 'now')]), true, 'sending(Cmd/Ctrl+Enter 交付在途):↑ 什么都不做');
eq(blocksHistoryOnArrowUp([bg]), true, 'bg-sending:↑ 什么都不做');
for (const state of ['queued', 'steering', 'reconcile']) eq(blocksHistoryOnArrowUp([dv(state)]), false, `${state}:不挡翻历史`);
for (const item of [plain, kept, { queueId: 'r', text: 'r', steerState: 'needs-review' }, { queueId: 'c', text: 'c', steerState: 'claiming' }]) {
  eq(blocksHistoryOnArrowUp([item]), false, `${item.steerState || '本地待发'}:不挡翻历史`);
}

// ── 多条队列:任一条在途就挡;位置不影响 ──
eq(blocksHistoryOnArrowUp([plain, kept, dv('withdrawing')]), true, '在途条目在队尾:挡');
eq(blocksHistoryOnArrowUp([bg, dv('queued')]), true, '在途条目在队首:挡');
eq(blocksHistoryOnArrowUp([dv('queued'), dv('steering'), dv('reconcile'), plain, kept]), false, '没有在途条目:不挡');

// ── 空与坏输入:不挡、不抛错 ──
eq(blocksHistoryOnArrowUp([]), false, '空队列:不挡');
eq(blocksHistoryOnArrowUp(undefined), false, '没有队列:不挡');
eq(blocksHistoryOnArrowUp(null), false, 'null:不挡');
eq(blocksHistoryOnArrowUp([null, undefined]), false, '队列里有空位:不挡、不抛错');
eq(blocksHistoryOnArrowUp([{ queueId: 'x', text: 'x', delivery: { state: 'sending' } }]), false, 'delivery 没有编号(不算已交付):不挡');

// ── 接线:ChatInput 从 steerQueue.js 导入它,并在召回扫描之后、翻历史之前调用(只读源码文字)──
const src = readFileSync(new URL('../../client/src/components/ChatInput.jsx', import.meta.url), 'utf8');
assert.match(src, /import \{[^}]*\bblocksHistoryOnArrowUp\b[^}]*\} from '\.\.\/utils\/steerQueue\.js';/, '从 steerQueue.js 导入'); checks++;
const branch = src.indexOf("if (e.key === 'ArrowUp' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && text.trim() === '') {");
const recall = src.indexOf('onEditFromQueue(queueItems[lastIdx].queueId);', branch);
const call = src.indexOf('if (blocksHistoryOnArrowUp(queueItems)) { e.preventDefault(); return; }', branch);
const history = src.indexOf('const history = readHistory();', branch);
assert.ok(branch > 0 && recall > branch && call > recall && history > call, '判据在「空输入框按 ↑」分支里、召回扫描之后、翻历史之前'); checks++;
assert.equal(src.indexOf('if (blocksHistoryOnArrowUp(', call + 1), -1, '只在这一处调用'); checks++;

console.log(`check-r223-arrowup-inflight: ${checks} 项全部通过`);
