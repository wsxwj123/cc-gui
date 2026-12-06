#!/usr/bin/env node
// 单测 r228 前端三处入口(接口 3.1.5–3.1.7):
//   T8 「检查点」下拉(App.jsx CheckpointButton)源码守卫:条目读 3.2.2(file-checkpoints,带 projectHash),每条显示提问文字与 zh-CN 时间、
//      不显示快照编号;没有「新快照」、每条删除与「删除本会话的全部回滚点」;列表下方恒有说明行;空列表文字不变;空手双击 Esc 打开不变;
//      回到检查点(restoreCheckpoint)改走公共流程 runFileRewindFlow(kind 'checkpoint'),不再调影子快照接口。
//   流程本身见 check-r228-file-rewind-flow;回到检查点的顺序、出口与结果句见 check-r188-rollback-flow 第 3 项、check-r216-rollback-anchor C 段、
//   check-r205-trim-failure-reason 6c。
// 跑法:node tests/unit/check-r228-checkpoint-panels.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks += 1; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks += 1; };
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

// ── T8 检查点下拉 ───────────────────────────────────────────────────────────────────────
{
  const A = read('client/src/App.jsx');
  const CB = A.slice(A.indexOf('function CheckpointButton('), A.indexOf('// ── Theme popover'));
  ok(CB.length > 500, '取到 CheckpointButton');
  ok(CB.includes('fetch(`/api/sessions/${encodeURIComponent(sessionId)}/file-checkpoints?projectHash=${encodeURIComponent(projectHash)}`)'), '条目读接口 3.2.2(带 projectHash)');
  ok(CB.includes('if (!sessionId || !projectHash) { setEntries([]); return; }'), '缺会话编号或工作区标识:不发请求,列表为空');
  ok(!CB.includes('/api/checkpoints'), '不再读写影子快照接口');
  for (const gone of ['新快照', '快照中', '删除这一条回滚点', '删除本会话的全部回滚点', '清理全部', '.sha', 'skipReason', 'Camera']) ok(!CB.includes(gone), `已去掉:${gone}`);
  ok(CB.includes('<p className="px-3 py-4 text-[11px] text-ink-faint text-center font-body">还没有 checkpoint</p>'), '空列表文字不变');
  ok(CB.includes('key={e.messageUuid} onClick={() => restore(e)}'), '每条按消息编号,点条目交给 onRestore');
  ok(CB.includes('>{e.label}</div>') && CB.includes("{new Date(e.ts).toLocaleString('zh-CN')}"), '每条显示提问文字与 zh-CN 本地时间');
  const NOTE = '只还原写文件、改文件工具改过的文件；命令行和子代理改的文件不会还原。';
  ok(A.includes(`const CHECKPOINT_TIMELINE_NOTE = '${NOTE}';`), '说明行文字照接口 3.1.5 原文');
  const iList = CB.indexOf('<div className="max-h-72 overflow-y-auto">');
  const iNote = CB.indexOf('{CHECKPOINT_TIMELINE_NOTE}</p>');
  ok(iList > 0 && iNote > iList, '说明行在列表下方');
  ok(CB.includes('</div>\n            <p className="px-3 py-2 text-[10px] text-ink-faint font-body leading-relaxed border-t border-white/10">{CHECKPOINT_TIMELINE_NOTE}</p>'),
    '说明行紧跟在列表容器之后、不带条件(空列表也显示)');
  ok(CB.includes('const escOpenedRef = useRef(0);') && CB.includes('if (!open) toggle();'), '空手双击 Esc 打开(openSignal)不变');
  const CP = A.slice(A.indexOf('const restoreCheckpoint = useCallback'), A.indexOf('// r211:手机抽屉里的时间线'));
  ok(CP.includes('const fr = await runFileRewindFlow({') && CP.includes("kind: 'checkpoint'") && CP.includes('label,'), '回到检查点走公共流程,确认框第二行用条目文字');
  ok(!CP.includes('/api/checkpoints') && !CP.includes('/restore`'), '不再调影子快照的 resolve / restore');
  eq(A.split('/api/checkpoints').length - 1, 0, 'App.jsx 里不再有任何影子快照接口调用');
}

console.log(`✓ check-r228-checkpoint-panels:${checks} 项断言全部通过`);
