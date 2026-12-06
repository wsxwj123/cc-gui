#!/usr/bin/env node
// 单测 r228 前端三处入口(接口 3.1.5–3.1.7):
//   T8 「检查点」下拉(App.jsx CheckpointButton)源码守卫:条目读 3.2.2(file-checkpoints,带 projectHash),每条显示提问文字与 zh-CN 时间、
//      不显示快照编号;没有「新快照」、每条删除与「删除本会话的全部回滚点」;列表下方恒有说明行;空列表文字不变;空手双击 Esc 打开不变;
//      回到检查点(restoreCheckpoint)改走公共流程 runFileRewindFlow(kind 'checkpoint'),不再调影子快照接口。
//   流程本身见 check-r228-file-rewind-flow;回到检查点的顺序、出口与结果句见 check-r188-rollback-flow 第 3 项、check-r216-rollback-anchor C 段、
//   check-r205-trim-failure-reason 6c。
//   T9 文件改动面板的「恢复」(FileChangesPanel ChangeItem,接口 3.1.6):按条目与接口结果得出显示哪一句的纯函数
//      (historyOps.js 的 fileRestore*),加上恢复链路的源码守卫(先挡子代理与 Bash → 确认 → git → 没有 messageUuid 直接提示 →
//      单文件恢复 3.2.3;不再调影子快照接口)。
// 跑法:node tests/unit/check-r228-checkpoint-panels.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  FILE_RESTORE_BLOCKED, FILE_RESTORE_NO_BACKUP, FILE_RESTORE_GIT_HEAD, FILE_RESTORE_ACTION_TEXTS,
  fileRestoreBlockedText, fileRestoreConfirmText, fileRestoreResult, fileRestoreFailedText,
} from '../../client/src/utils/historyOps.js';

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

// ── T9 文件改动面板的「恢复」:纯函数 ─────────────────────────────────────────────────────────────
{
  // 文字照接口 3.1.6 原文
  eq(FILE_RESTORE_BLOCKED, '无法单独恢复：这个文件是命令行（Bash）或子代理改的，命令行没有为它保存备份。', '子代理 / Bash 的提示句');
  eq(FILE_RESTORE_NO_BACKUP, '恢复失败：这一轮没有这个文件的备份（开启原生快照之前的回合，或备份已被清理），无法单独恢复', '没有 messageUuid 的提示句');
  eq(FILE_RESTORE_GIT_HEAD, '已恢复到 git HEAD', 'git 恢复的闪字');
  eq({ ...FILE_RESTORE_ACTION_TEXTS }, {
    restored: '已恢复到这一轮之前',
    deleted: '已删除（这一轮新建的文件）',
    'already-absent': '已恢复到这一轮之前（文件本来就不存在）',
    unchanged: '已是这一轮之前的内容，没有改动',
  }, '四种 action 的闪字');
  eq(fileRestoreFailedText('x 出错'), '恢复失败：x 出错', '失败句');

  // 哪些条目不发请求
  eq(fileRestoreBlockedText({ type: 'edit', file: '/w/a.txt', subagent: 'abc' }), FILE_RESTORE_BLOCKED, '子代理条目(带 subagent)');
  eq(fileRestoreBlockedText({ type: 'write', file: '/w/a.txt', subagent: 'abc' }), FILE_RESTORE_BLOCKED, '子代理 Write 条目');
  eq(fileRestoreBlockedText({ type: 'bash', command: 'rm a.txt' }), FILE_RESTORE_BLOCKED, 'Bash 条目');
  eq(fileRestoreBlockedText({ type: 'edit', file: '/w/a.txt', messageUuid: 'u1' }), null, '主会话 Edit 条目照常恢复');
  eq(fileRestoreBlockedText({ type: 'write', file: '/w/a.txt', messageUuid: null }), null, '没有 messageUuid 的主会话条目也先确认(之后 git 不成才提示)');
  eq(fileRestoreBlockedText(null), null, '空条目不算');

  // 确认框四行
  eq(fileRestoreConfirmText('/w/sub/a.txt').split('\n'), [
    '恢复这个文件？', '/w/sub/a.txt', '· 归 git 管：恢复到最近一次提交，丢失全部未提交修改', '· 不归 git 管：恢复到这一轮之前，这一轮新建的文件会被删除',
  ], '确认框:标题 / 路径 / 两行说明');

  // 3.2.3 应答 → 闪字或提示
  for (const [action, text] of Object.entries(FILE_RESTORE_ACTION_TEXTS)) {
    eq(fileRestoreResult({ status: 200, body: { ok: true, action } }), { flash: text }, `200 action ${action} → 闪字`);
  }
  const MISSING = '这一轮没有这个文件的备份（开启原生快照之前的回合、超出命令行保留的最近 100 轮，或备份已被清理），无法单独恢复';
  eq(fileRestoreResult({ status: 404, body: { ok: false, code: 'FILE_BACKUP_MISSING', error: MISSING } }), { alert: `恢复失败：${MISSING}` }, '404 → 恢复失败：<error>');
  eq(fileRestoreResult({ status: 403, body: { ok: false, code: 'FILE_RESTORE_REJECTED', error: '这个文件在工作区外，不能单独恢复' } }),
    { alert: '恢复失败：这个文件在工作区外，不能单独恢复' }, '403 → 恢复失败：<error>');
  eq(fileRestoreResult({ status: 409, body: { ok: false, code: 'SESSION_RUNNING', error: '会话正在回复，请先停止再恢复文件' } }),
    { alert: '恢复失败：会话正在回复，请先停止再恢复文件' }, '409 → 恢复失败：<error>');
  eq(fileRestoreResult({ status: 502, body: {} }), { alert: '恢复失败：请求失败（HTTP 502）' }, '没有 error(网关 HTML 等)→ 写 HTTP 状态');
  eq(fileRestoreResult({ status: 0, body: {} }), { alert: '恢复失败：请求没有发出去' }, '没有状态 → 请求没有发出去');
  eq(fileRestoreResult({ status: 200, body: { ok: false, error: '恢复没有完成：磁盘已满' } }), { alert: '恢复失败：恢复没有完成：磁盘已满' }, '200 但 ok 不是 true → 失败');
  ok('alert' in fileRestoreResult({ status: 200, body: { ok: true, action: 'weird' } }), '不认识的 action 不当成功');
  ok('alert' in fileRestoreResult({ status: 200, body: { ok: true, action: 'toString' } }), '原型链上的名字不当成功');
  ok('alert' in fileRestoreResult(undefined), '空应答不抛错');
}

// ── T9 文件改动面板的「恢复」:源码守卫 ───────────────────────────────────────────────────────────────
{
  const F = read('client/src/components/FileChangesPanel.jsx');
  const RV = F.slice(F.indexOf('const revert = async (e) =>'), F.indexOf('const open = async (e) =>'));
  ok(RV.length > 300, '取到 ChangeItem 的 revert');
  const at = (s) => { const i = RV.indexOf(s); ok(i >= 0, `revert 里应有:${s}`); return i; };
  const iBlocked = at('const blocked = fileRestoreBlockedText(change);');
  const iBlockedAlert = at('if (blocked) { confirmDialog(blocked); return; }');
  const iConfirm = at('if (!(await confirmDialog(fileRestoreConfirmText(file), { danger: true }))) return;');
  const iGit = at("fetch('/api/file/revert', {");
  const iGitOk = at('if (res.ok) { markReverted(FILE_RESTORE_GIT_HEAD); return; }');
  const iNoUuid = at('if (!messageUuid) { confirmDialog(FILE_RESTORE_NO_BACKUP); return; }');
  const iRestore = at('fetch(`/api/sessions/${encodeURIComponent(sessionId)}/restore-file`, {');
  ok(iBlocked < iBlockedAlert && iBlockedAlert < iConfirm && iConfirm < iGit && iGit < iGitOk && iGitOk < iNoUuid && iNoUuid < iRestore,
    '顺序:挡子代理与 Bash(不确认、不发请求)→ 确认 → git → 没有 messageUuid 直接提示 → 单文件恢复');
  at('body: JSON.stringify({ projectHash, messageUuid, file }),');
  at('const out = fileRestoreResult({ status: r.status, body: await r.json().catch(() => ({})) });');
  at('if (out.flash) markReverted(out.flash);');
  at('else confirmDialog(out.alert);');
  at('catch (err) { confirmDialog(fileRestoreFailedText(err.message)); }');
  ok(!RV.includes('allowDeleteUntracked: true'), 'git 链路不授权删除未跟踪文件');
  ok(!F.includes('/api/checkpoints') && !F.includes('/resolve?') && !F.includes('allowDelete:'), '不再调影子快照的 resolve / restore-file');
  ok(!/(^|[^.\w])alert\(/.test(F) && !/window\.confirm\(|(^|[^.\w])confirm\(/.test(F), '不用原生 alert / confirm');
  ok(F.includes('<Check size={10} /> {flash}'), '闪字显示实际结果句');
  ok(F.includes("title={reverted ? '已恢复' : '恢复到 git HEAD'}"), '按钮 title 不变');
  ok(F.includes('projectHash={projectHash}') && !/\bcwd\b/.test(F), 'ChangeItem 改传工作区标识,不再用工作目录');
}

console.log(`✓ check-r228-checkpoint-panels:${checks} 项断言全部通过`);
