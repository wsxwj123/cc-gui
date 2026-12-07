#!/usr/bin/env node
// 单测 r228 T7:文件还原确认框的拼装(client/src/utils/historyOps.js 的 fileRewindConfirmText,接口 3.1.2–3.1.4)。
//   四个入口(回退消息和文件 / 编辑后重发 / 只还原文件 / 回到检查点)的标题行与按钮;空清单;工作区外的文件单列一段、
//   计入 N;每段最多 20 行加「· 另有 M 个」;回合在跑那一行;没有备份(3.1.3)两种写法;测试锁定后补定的「没有单独的文件备份」
//   (预演回 404 MESSAGE_NOT_FOUND,6b 段);409 之后按新清单再确认。
//   期望的文字一律照接口文件原文逐字写在这里,不从被测模块取 —— 改了文案这里会红。
// 跑法:node tests/unit/check-r228-rewind-confirm-text.mjs
import assert from 'node:assert/strict';
import { fileRewindConfirmText, relativeInCwd } from '../../client/src/utils/historyOps.js';

let checks = 0;
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks += 1; };
const ok = (c, m) => { assert.ok(c, m); checks += 1; };

const NOTE = '命令行（Bash）和子代理改动的文件不会还原。';
const RUNNING = '当前回合还在进行，确认后会先停止它。';
const NO_FILES = '这条消息之后没有需要还原的文件。';
const REASON = '这一轮没有文件备份（开启原生快照之前的回合、超出命令行保留的最近 100 轮、备份已被清理，或设置里关闭了文件备份）';
const CWD = '/Users/me/proj';
const lines = (r) => r.message.split('\n');

// ── 1 四个入口:标题、清单、恒有的提示行、按钮 ─────────────────────────────────────────────
{
  const files = [`${CWD}/src/a.js`, `${CWD}/README.md`];
  const list = ['会被还原的文件（2 个）：', '· src/a.js', '· README.md'];
  const both = fileRewindConfirmText({ kind: 'both', files, cwd: CWD });
  eq(lines(both), ['回退消息和文件？', ...list, NOTE], '回退消息和文件:标题 → 清单 → 恒有的提示');
  eq([both.confirmText, both.cancelText, both.alert], ['回退', '取消', false], '回退消息和文件的按钮');
  const edit = fileRewindConfirmText({ kind: 'edit', files, cwd: CWD });
  eq(lines(edit), ['还原文件并回退到这条消息之前，再发送编辑后的内容？', ...list, NOTE], '编辑后重发的标题');
  eq([edit.confirmText, edit.cancelText], ['还原并发送', '取消'], '编辑后重发的按钮');
  const only = fileRewindConfirmText({ kind: 'files', files, cwd: CWD });
  eq(lines(only), ['只还原文件？对话保持原样。', ...list, NOTE], '只还原文件的标题');
  eq([only.confirmText, only.cancelText], ['还原', '取消'], '只还原文件的按钮');
  const label = '  请把\n登录页   改成两栏布局，' + '左边放表单右边放插图'.repeat(8);
  const cp = fileRewindConfirmText({ kind: 'checkpoint', files, cwd: CWD, label });
  const head = label.replace(/\s+/g, ' ').trim().slice(0, 60);
  eq(head.length, 60, '取的是压空白后的前 60 字');
  eq(lines(cp), ['回到这条消息发送前？', head, ...list, '会话消息回退到这条消息之前。', NOTE], '回到检查点:标题下一行是提问前 60 字,清单后多一行');
  eq([cp.confirmText, cp.cancelText], ['回到这里', '取消'], '回到检查点的按钮');
  eq(lines(fileRewindConfirmText({ kind: 'checkpoint', files: [], cwd: CWD, label: '' })), ['回到这条消息发送前？', NO_FILES, '会话消息回退到这条消息之前。', NOTE], '回到检查点没有文字时不留空行');
  eq(fileRewindConfirmText({ kind: 'nope', files: [] }).confirmText, '回退', '未知入口按回退消息和文件处理');
}

// ── 2 空清单 ───────────────────────────────────────────────────────────────────────────
for (const kind of ['both', 'edit', 'files']) {
  const r = fileRewindConfirmText({ kind, files: [], cwd: CWD });
  eq(lines(r).slice(1), [NO_FILES, NOTE], `${kind}:清单为空写明没有需要还原的文件`);
  ok(!r.message.includes('会被还原的文件'), `${kind}:空清单不出现清单标题`);
}

// ── 3 工作区外的文件单列一段(只在那一段出现,计入 N)────────────────────────────────────────
{
  const files = [`${CWD}/src/a.js`, '/etc/hosts', `${CWD}-other/x.txt`, `${CWD}/b/c.md`];
  const r = fileRewindConfirmText({ kind: 'both', files, cwd: `${CWD}/` });
  eq(lines(r), ['回退消息和文件？', '会被还原的文件（4 个）：', '· src/a.js', '· b/c.md', '以下文件在工作区外：', '· /etc/hosts', `· ${CWD}-other/x.txt`, NOTE],
    '工作区外的写绝对路径、单列一段;同名前缀的兄弟目录算工作区外;N 含两段');
  eq(r.message.split('/etc/hosts').length - 1, 1, '工作区外的文件不在第一段重复');
  const noCwd = fileRewindConfirmText({ kind: 'both', files: ['/a/b.js', '/c.js'], cwd: '' });
  eq(lines(noCwd), ['回退消息和文件？', '会被还原的文件（2 个）：', '· /a/b.js', '· /c.js', NOTE], '不知道工作目录时一律写绝对路径、不单列');
  // Windows 形态:盘符不分大小写,两种分隔符都认
  eq(relativeInCwd('c:\\Work\\proj\\src\\a.js', 'C:\\work\\proj'), 'src\\a.js', 'Windows 路径不分大小写');
  eq(relativeInCwd('C:/work/proj/src/a.js', 'C:\\work\\proj\\'), 'src/a.js', '分隔符混用也认');
  eq(relativeInCwd('/Users/me/projX/a.js', '/Users/me/proj'), null, '只是前缀相同不算在工作区内');
  eq(relativeInCwd('/Users/Me/proj/a.js', '/Users/me/proj'), null, '非 Windows 路径区分大小写');
  eq(relativeInCwd('/etc/hosts', '/'), 'etc/hosts', '工作目录是根目录');
}

// ── 4 每段最多 20 行,超出加「· 另有 M 个」─────────────────────────────────────────────────
{
  const inside = Array.from({ length: 23 }, (_, i) => `${CWD}/f${i}.txt`);
  const outside = Array.from({ length: 25 }, (_, i) => `/tmp/o${i}.txt`);
  const r = lines(fileRewindConfirmText({ kind: 'files', files: [...inside, ...outside], cwd: CWD }));
  eq(r[1], '会被还原的文件（48 个）：', 'N 是两段合计');
  const outAt = r.indexOf('以下文件在工作区外：');
  eq(r.slice(2, outAt).length, 21, '第一段 20 行 + 另有');
  eq([r[2], r[21], r[22]], ['· f0.txt', '· f19.txt', '· 另有 3 个'], '第一段只列前 20 个');
  eq(r.slice(outAt + 1, r.length - 1).length, 21, '工作区外一段 20 行 + 另有');
  eq(r[r.length - 2], '· 另有 5 个', '工作区外一段末尾的另有');
  eq(r[r.length - 1], NOTE, '恒有的提示在最后');
  const exact = lines(fileRewindConfirmText({ kind: 'files', files: inside.slice(0, 20), cwd: CWD }));
  ok(!exact.some((l) => l.startsWith('· 另有')), '恰好 20 个不加另有');
}

// ── 5 回合在跑 ─────────────────────────────────────────────────────────────────────────
{
  for (const kind of ['both', 'edit', 'files', 'checkpoint']) {
    const r = lines(fileRewindConfirmText({ kind, files: [`${CWD}/a`], cwd: CWD, running: true }));
    eq(r.slice(-2), [NOTE, RUNNING], `${kind}:回合在跑时最后一行是先停止的提示`);
  }
  ok(!fileRewindConfirmText({ kind: 'both', files: [], running: false }).message.includes(RUNNING), '不在跑时没有这一行');
}

// ── 6 没有备份(3.1.3)─────────────────────────────────────────────────────────────────
{
  for (const kind of ['both', 'edit', 'checkpoint']) {
    const r = fileRewindConfirmText({ kind, missing: true });
    eq(r.message, `${REASON}，只能回退对话，工作区文件不会改动。`, `${kind}:没有备份只能回退对话`);
    eq([r.confirmText, r.cancelText, r.alert], ['只回退对话', '取消', false], `${kind}:按钮`);
    eq(lines(fileRewindConfirmText({ kind, missing: true, running: true })), [`${REASON}，只能回退对话，工作区文件不会改动。`, RUNNING], `${kind}:回合在跑时加那一行`);
  }
  const f = fileRewindConfirmText({ kind: 'files', missing: true, running: true });
  eq([f.message, f.alert], [`${REASON}，无法还原文件。`, true], '只还原文件没有备份:只是提示');
  eq(fileRewindConfirmText({ kind: 'both', missing: true, code: 'FILE_CHECKPOINT_MISSING' }).message, `${REASON}，只能回退对话，工作区文件不会改动。`, '显式传 FILE_CHECKPOINT_MISSING 同不传');
}

// ── 6b 测试锁定后补定(3.1.3):预演回 404 MESSAGE_NOT_FOUND —— 原因句换成「这条消息没有单独的文件备份…」────────────
{
  const NO_OWN = '这条消息没有单独的文件备份（回合进行中并入，或还没写进会话记录）';
  for (const kind of ['both', 'edit']) {
    const r = fileRewindConfirmText({ kind, missing: true, code: 'MESSAGE_NOT_FOUND' });
    eq(r.message, `${NO_OWN}，只能回退对话，工作区文件不会改动。`, `${kind}:没有单独的文件备份,只能回退对话`);
    eq([r.confirmText, r.cancelText, r.alert], ['只回退对话', '取消', false], `${kind}:按钮`);
    eq(lines(fileRewindConfirmText({ kind, missing: true, code: 'MESSAGE_NOT_FOUND', running: true })), [`${NO_OWN}，只能回退对话，工作区文件不会改动。`, RUNNING], `${kind}:回合在跑时加那一行`);
  }
  const f = fileRewindConfirmText({ kind: 'files', missing: true, code: 'MESSAGE_NOT_FOUND', running: true });
  eq([f.message, f.alert], [`${NO_OWN}，无法还原文件。`, true], '只还原文件:提示无法还原文件(不加回合在跑那一行)');
  ok(!fileRewindConfirmText({ kind: 'both', missing: true, code: 'MESSAGE_NOT_FOUND' }).message.includes(REASON), '不混入「这一轮没有文件备份」那一句');
  eq(lines(fileRewindConfirmText({ kind: 'both', files: [`${CWD}/a.js`], cwd: CWD, code: 'MESSAGE_NOT_FOUND' })), ['回退消息和文件？', '会被还原的文件（1 个）：', '· a.js', NOTE], '没有 missing 时 code 不起作用');
}

// ── 7 409 FILE_REWIND_CHANGED 之后按新清单再确认 ─────────────────────────────────────────
{
  const r = fileRewindConfirmText({ kind: 'checkpoint', files: [`${CWD}/a.js`, '/x/y'], cwd: CWD, label: '提问', running: true, changed: true });
  eq(lines(r), ['要还原的文件在确认之后有变化，按新的清单还原吗？', '会被还原的文件（2 个）：', '· a.js', '以下文件在工作区外：', '· /x/y', NOTE],
    '再确认:问句 + 新清单(3.1.2 第 2 行格式)+ 第 4 行,不带标题、提问文字、检查点行与回合在跑行');
  eq([r.confirmText, r.cancelText], ['还原', '不还原文件'], '再确认的按钮');
  eq(lines(fileRewindConfirmText({ kind: 'files', files: [], changed: true })), ['要还原的文件在确认之后有变化，按新的清单还原吗？', NO_FILES, NOTE], '新清单为空');
}

console.log(`✓ check-r228-rewind-confirm-text:${checks} 项断言全部通过`);
