#!/usr/bin/env node
// 单测 r228 前端三处入口(接口 3.1.5–3.1.7):
//   T8 「检查点」下拉(App.jsx CheckpointButton)源码守卫:条目读 3.2.2(file-checkpoints,带 projectHash),每条显示提问文字与 zh-CN 时间、
//      不显示快照编号;没有「新快照」、每条删除与「删除本会话的全部回滚点」;列表下方恒有说明行;空列表文字不变;空手双击 Esc 打开不变;
//      回到检查点(restoreCheckpoint)改走公共流程 runFileRewindFlow(kind 'checkpoint'),不再调影子快照接口。
//   流程本身见 check-r228-file-rewind-flow;回到检查点的顺序、出口与结果句见 check-r188-rollback-flow 第 3 项、check-r216-rollback-anchor C 段、
//   check-r205-trim-failure-reason 6c。
//   T9 文件改动面板的「恢复」(FileChangesPanel ChangeItem,接口 3.1.6):按条目与接口结果得出显示哪一句的纯函数
//      (historyOps.js 的 fileRestore*),加上恢复链路的源码守卫(先挡 Bash → 确认 → git → 子代理改的文件 git 不成直接提示 →
//      没有 messageUuid 直接提示 → 单文件恢复 3.2.3;不再调影子快照接口)。测试锁定后补定(D7):子代理改的文件不再一律只提示,
//      照样确认、走 git,git 不成才提示无法单独恢复(确认框第四行换成子代理的说明)。
//   T11 设置「回滚点占用」(SettingsPanel CheckpointsTab,接口 3.1.7)源码守卫:说明文字照接口原文;按钮与确认文字不变;
//      快照条数(count)读不到为 null 时不显示条数(确认框只写大小、行副标题不渲染、右侧不写「N 条 · 」)。
// 跑法:node tests/unit/check-r228-checkpoint-panels.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  FILE_RESTORE_BLOCKED, FILE_RESTORE_NO_BACKUP, FILE_RESTORE_GIT_HEAD, FILE_RESTORE_ACTION_TEXTS,
  fileRestoreBlockedText, fileRestoreConfirmText, fileRestoreAfterGit, fileRestoreResult, fileRestoreFailedText,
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
  ok(CB.includes('<p className="px-3 py-4 text-[0.75rem] text-ink-faint text-center font-body">还没有 checkpoint</p>'), '空列表文字不变');
  ok(CB.includes('key={e.messageUuid} onClick={() => restore(e)}'), '每条按消息编号,点条目交给 onRestore');
  ok(CB.includes('>{e.label}</div>') && CB.includes("{new Date(e.ts).toLocaleString('zh-CN')}"), '每条显示提问文字与 zh-CN 本地时间');
  const NOTE = '只还原写文件、改文件工具改过的文件；命令行和子代理改的文件不会还原。';
  ok(A.includes(`const CHECKPOINT_TIMELINE_NOTE = '${NOTE}';`), '说明行文字照接口 3.1.5 原文');
  const iList = CB.indexOf('<div className="max-h-72 overflow-y-auto">');
  const iNote = CB.indexOf('{CHECKPOINT_TIMELINE_NOTE}</p>');
  ok(iList > 0 && iNote > iList, '说明行在列表下方');
  ok(CB.includes('</div>\n            <p className="px-3 py-2 text-[0.75rem] text-ink-faint font-body leading-relaxed border-t border-white/10">{CHECKPOINT_TIMELINE_NOTE}</p>'),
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

  // 哪些条目不发请求。测试锁定后补定(D7):子代理改的文件(Edit / Write)原来在这里就挡下(期望 FILE_RESTORE_BLOCKED),
  // 改为照样确认、走 git,这两条的期望改成 null;子代理的 Bash 条目仍挡下(新增一条)。
  eq(fileRestoreBlockedText({ type: 'edit', file: '/w/a.txt', subagent: 'abc' }), null, '子代理条目(带 subagent):不挡,先确认再走 git');
  eq(fileRestoreBlockedText({ type: 'write', file: '/w/a.txt', subagent: 'abc' }), null, '子代理 Write 条目:不挡');
  eq(fileRestoreBlockedText({ type: 'bash', command: 'rm a.txt', subagent: 'abc' }), FILE_RESTORE_BLOCKED, '子代理的 Bash 条目仍不发请求');
  eq(fileRestoreBlockedText({ type: 'bash', command: 'rm a.txt' }), FILE_RESTORE_BLOCKED, 'Bash 条目');
  eq(fileRestoreBlockedText({ type: 'edit', file: '/w/a.txt', messageUuid: 'u1' }), null, '主会话 Edit 条目照常恢复');
  eq(fileRestoreBlockedText({ type: 'write', file: '/w/a.txt', messageUuid: null }), null, '没有 messageUuid 的主会话条目也先确认(之后 git 不成才提示)');
  eq(fileRestoreBlockedText(null), null, '空条目不算');

  // 确认框四行
  eq(fileRestoreConfirmText('/w/sub/a.txt').split('\n'), [
    '恢复这个文件？', '/w/sub/a.txt', '· 归 git 管：恢复到最近一次提交，丢失全部未提交修改', '· 不归 git 管：恢复到这一轮之前，这一轮新建的文件会被删除',
  ], '确认框:标题 / 路径 / 两行说明');
  eq(fileRestoreConfirmText('/w/sub/a.txt', { type: 'edit', file: '/w/sub/a.txt', messageUuid: 'u1' }), fileRestoreConfirmText('/w/sub/a.txt'), '主对话条目传进来与不传相同');
  // D7:子代理改的文件,第四行说明它没有备份、无法单独恢复(照接口 3.1.6 原文)
  eq(fileRestoreConfirmText('/w/sub/a.txt', { type: 'edit', file: '/w/sub/a.txt', subagent: 'abc' }).split('\n'), [
    '恢复这个文件？', '/w/sub/a.txt', '· 归 git 管：恢复到最近一次提交，丢失全部未提交修改', '· 不归 git 管：这个文件是子代理改的，命令行没有为它保存备份，无法单独恢复',
  ], '子代理条目的确认框');

  // D7:git 那一步之后的三条路径
  const SUB = { type: 'write', file: '/w/a.txt', subagent: 'abc', messageUuid: null };
  const MAIN = { type: 'edit', file: '/w/a.txt', messageUuid: 'u1' };
  eq(fileRestoreAfterGit(SUB, true), { flash: '已恢复到 git HEAD' }, '子代理改的文件归 git 管:git 成功 → 已恢复到 git HEAD');
  eq(fileRestoreAfterGit(SUB, false), { alert: FILE_RESTORE_BLOCKED }, '子代理改的文件不归 git 管(git 不成):提示无法单独恢复,不走单文件恢复');
  eq(fileRestoreAfterGit({ ...SUB, messageUuid: 'u9' }, false), { alert: FILE_RESTORE_BLOCKED }, '子代理条目即使带了编号也不走单文件恢复');
  eq(fileRestoreAfterGit(MAIN, true), { flash: '已恢复到 git HEAD' }, '主对话条目:git 成功 → 已恢复到 git HEAD');
  eq(fileRestoreAfterGit(MAIN, false), { native: true }, '主对话条目:git 不成 → 按这一轮的备份单独恢复');
  eq(fileRestoreAfterGit({ type: 'edit', file: '/w/a.txt', messageUuid: null }, false), { native: true }, '主对话条目没有编号:同样交给调用处(由它提示没有备份)');
  eq(fileRestoreAfterGit(null, false), { native: true }, '空条目不抛错');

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
  // D7(测试锁定后补定)改了三处锚点:确认框文字按条目出(传 change);git 成功的闪字与子代理 git 不成的提示改由 fileRestoreAfterGit
  // 给出(原锚点「if (res.ok) { markReverted(FILE_RESTORE_GIT_HEAD); return; }」换成下面三行);请求抛错时子代理条目按 git 没恢复提示。
  const iBlocked = at('const blocked = fileRestoreBlockedText(change);');
  const iBlockedAlert = at('if (blocked) { confirmDialog(blocked); return; }');
  const iConfirm = at('if (!(await confirmDialog(fileRestoreConfirmText(file, change), { danger: true }))) return;');
  const iGit = at("fetch('/api/file/revert', {");
  const iAfterGit = at('const afterGit = fileRestoreAfterGit(change, res.ok);');
  const iGitOk = at('if (afterGit.flash) { markReverted(afterGit.flash); return; }');
  const iGitOnly = at('if (afterGit.alert) { confirmDialog(afterGit.alert); return; }');
  const iNoUuid = at('if (!messageUuid) { confirmDialog(FILE_RESTORE_NO_BACKUP); return; }');
  const iRestore = at('fetch(`/api/sessions/${encodeURIComponent(sessionId)}/restore-file`, {');
  ok(iBlocked < iBlockedAlert && iBlockedAlert < iConfirm && iConfirm < iGit && iGit < iAfterGit && iAfterGit < iGitOk && iGitOk < iGitOnly
    && iGitOnly < iNoUuid && iNoUuid < iRestore,
    '顺序:挡 Bash(不确认、不发请求)→ 确认 → git → git 成功闪字 / 子代理改的文件 git 不成直接提示 → 没有 messageUuid 直接提示 → 单文件恢复');
  at('body: JSON.stringify({ projectHash, messageUuid, file }),');
  at('const out = fileRestoreResult({ status: r.status, body: await r.json().catch(() => ({})) });');
  at('if (out.flash) markReverted(out.flash);');
  at('else confirmDialog(out.alert);');
  at('catch (err) { confirmDialog(fileRestoreAfterGit(change, false).alert || fileRestoreFailedText(err.message)); }');
  ok(!RV.includes('allowDeleteUntracked: true'), 'git 链路不授权删除未跟踪文件');
  ok(!F.includes('/api/checkpoints') && !F.includes('/resolve?') && !F.includes('allowDelete:'), '不再调影子快照的 resolve / restore-file');
  ok(!/(^|[^.\w])alert\(/.test(F) && !/window\.confirm\(|(^|[^.\w])confirm\(/.test(F), '不用原生 alert / confirm');
  ok(F.includes('<Check size={10} /> {flash}'), '闪字显示实际结果句');
  ok(F.includes("title={reverted ? '已恢复' : '恢复到 git HEAD'}"), '按钮 title 不变');
  ok(F.includes('projectHash={projectHash}') && !/\bcwd\b/.test(F), 'ChangeItem 改传工作区标识,不再用工作目录');
}

// ── T11 设置「回滚点占用」(SettingsPanel CheckpointsTab,接口 3.1.7)────────────────────────────────────
{
  const S = read('client/src/components/SettingsPanel.jsx');
  const CT = S.slice(S.indexOf('function CheckpointsTab()'), S.indexOf('function CloseBehaviorPicker()'));
  ok(CT.length > 1000, '取到 CheckpointsTab');
  // 说明文字照接口原文;Windows 路径照原来的写法
  ok(CT.includes('<b>这是什么：</b>停用前每次发消息前存下的整目录快照，存在 <code className="font-mono">~/.claude/gui/checkpoints</code>（Windows 在 <code className="font-mono">%USERPROFILE%\\.claude\\gui\\checkpoints</code>）。现在文件还原改用命令行自己的备份，不再新建这类快照，旧快照也不会自动删除。'),
    '「这是什么」一段');
  ok(CT.includes('<br /><b>删了有什么影响：</b>只是没法再用它们恢复，<b>不影响当前对话、已有文件和命令行自己的备份</b>。'), '「删了有什么影响」一段');
  for (const gone of ['为什么要清理', '系统会把当前工作目录快照一份存到本机的回滚点目录', '最近 20 条 / 30 天', '只是没法再回到那些时刻']) ok(!CT.includes(gone), `旧说明已去掉:${gone}`);
  // 按钮与确认文字不变
  ok(CT.includes('<Trash2 size={11} /> 一键清理') && CT.includes('title="删除该会话的全部回滚点"'), '一键清理与按会话删除的按钮还在');
  ok(CT.includes('`确定清理全部 ${data.sessions.length} 个会话的回滚点？将释放 ${fmtBytes(data.totalBytes)}。\\n删除后这些回滚点无法再用来还原文件,不影响当前对话。`'), '一键清理的确认文字不变');
  ok(CT.includes('`删除该会话的全部回滚点(${amount})？\\n删除后这些回滚点无法再用来还原文件,不影响当前对话。`'), '按会话删除的确认文字(条数部分见下)');
  // count 读不到(null)时不显示条数:确认框只写大小,行副标题(没有标题时)不渲染,右侧不写「N 条 · 」
  ok(S.includes('const checkpointCountKnown = (s) => Number.isFinite(s?.count);'), '条数是否读得到的判断');
  ok(CT.includes('const amount = checkpointCountKnown(s) ? `${s.count} 个快照,${fmtBytes(s.bytes)}` : fmtBytes(s.bytes);'), '确认框:条数读得到时与原来逐字相同,读不到时只写大小');
  ok(CT.includes('{(s.title || checkpointCountKnown(s)) && (') && CT.includes('{s.title ? s.sessionId : `${s.count} 个快照`}'), '行副标题:没有标题且条数读不到时不渲染');
  ok(CT.includes("{s.title && checkpointCountKnown(s) ? `${s.count} 条 · ` : ''}{fmtBytes(s.bytes)}"), '右侧:条数读不到时只显示大小');
  eq(CT.split('${s.count}').length - 1, 3, '用到条数的只有上面三处');
}

console.log(`✓ check-r228-checkpoint-panels:${checks} 项断言全部通过`);
