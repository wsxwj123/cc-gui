// r228 用例工具。夹具、界面入口、场景搭建复用 r225 的 helpers(只当基础设施用);断言只走页面、HTTP 接口、磁盘。
// 不 import 产品源码,不 import 要退役的旧套件。
import { expect } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { scene, startTurn, resultsSince, sleep } from '../../r225-native-perm/helpers/kit.mjs';
import { claudeDir, homeDir, seedSession, encodeProjectDir, uniq, makeWorkspace, wsRoot, dataRoot } from '../../r225-native-perm/helpers/fixtures.mjs';
import { sendPrompt } from '../../r225-native-perm/helpers/ui.mjs';

export { sleep, claudeDir, homeDir, uniq, startTurn, sendPrompt, seedSession, makeWorkspace, wsRoot, dataRoot, encodeProjectDir };
export const API = () => process.env.R228_API_BASE;

// ---------- 文案(接口文件原文,全角标点) ----------
export const TXT = {
  noteBash: '命令行（Bash）和子代理改动的文件不会还原。',
  noFiles: '这条消息之后没有需要还原的文件。',
  missingReason: '这一轮没有文件备份（开启原生快照之前的回合、超出命令行保留的最近 100 轮、备份已被清理，或设置里关闭了文件备份）',
  running: '当前回合还在进行，确认后会先停止它。',
  cpFooter: '只还原写文件、改文件工具改过的文件；命令行和子代理改的文件不会还原。',
};

// ---------- HTTP ----------
export async function api(method, url, body) {
  const r = await fetch(`${API()}${url}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, json, text };
}
export const rewind = (w, messageUuid, extra = {}) => api('POST', `/api/sessions/${w.sid}/rewind-files`, { projectHash: w.hash, messageUuid, ...extra });
export const restoreFile = (w, messageUuid, file) => api('POST', `/api/sessions/${w.sid}/restore-file`, { projectHash: w.hash, messageUuid, file });
export const previewHashOf = (files) => crypto.createHash('sha256').update([...files].sort().join('\n')).digest('hex').slice(0, 16);

// ---------- 页面上一闪而过的文字:用 MutationObserver 全程记下 ----------
export async function installSeen(page) {
  await page.addInitScript(() => {
    window.__seen = [];
    const take = (n) => { try { const t = (n.nodeType === 1 ? n.innerText || n.textContent : n.textContent) || ''; if (t.trim()) window.__seen.push(t); } catch { /* */ } };
    const start = () => new MutationObserver((ms) => { for (const m of ms) { m.addedNodes.forEach(take); if (m.type === 'characterData') take(m.target); } }).observe(document, { childList: true, subtree: true, characterData: true });
    if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
  });
}
export const seenText = (page) => page.evaluate(() => (window.__seen || []).join('\n')).catch(() => '');
/** 等页面(任何时刻)出现过某段文字。 */
export const expectSeen = (page, frag, what, timeout = 30_000) =>
  expect.poll(async () => (await seenText(page)).includes(frag), { message: `${what}:页面应出现「${frag}」`, timeout, intervals: [200, 300, 500] }).toBe(true);

// ---------- 场景 ----------
export async function mk(page, name, opts = {}) {
  await installSeen(page);
  const w = await scene(page, name, { mode: 'bypassPermissions', ...opts });
  w.hash = encodeProjectDir(w.cwd);
  w.n = 0; // 模型已经收到的工具结果个数(本场景累计)
  w.abs = (rel) => path.join(w.cwd, rel);
  w.jsonl = path.join(claudeDir(), 'projects', w.hash, `${w.sid}.jsonl`);
  w.historyDir = path.join(claudeDir(), 'file-history', w.sid);
  return w;
}
export const stopBtn = (page) => page.locator('[data-cgui="stop-btn"]');
/** 发一轮(steps 为假模型要发的工具调用),等模型收到全部结果且停止键消失。返回 { mark, text, uuid }。 */
export async function turn(page, w, steps, { wait = true } = {}) {
  const mark = await startTurn(page, steps);
  const text = `${mark} 请按约定调用工具`;
  if (wait) await settle(page, w, steps.length);
  const uuid = await userUuidOf(w, mark);
  return { mark, text, uuid, steps };
}
export async function settle(page, w, stepCount) {
  w.n += stepCount;
  await expect.poll(() => resultsSince(w.t0).length, { message: `模型应累计收到 ${w.n} 个工具结果`, timeout: 120_000, intervals: [400] }).toBeGreaterThanOrEqual(w.n);
  await expect(stopBtn(page), '这一轮应已结束(停止键消失)').toHaveCount(0, { timeout: 60_000 });
}
export function records(w) {
  try { return fs.readFileSync(w.jsonl, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; }
}
const textOfContent = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b && b.text) || '').join('') : '');
/** 会话记录里含 frag 的最后一条用户提问的编号;找不到返回 null。 */
export async function userUuidOf(w, frag) {
  let found = null;
  await expect.poll(() => { found = [...records(w)].reverse().find((r) => r.type === 'user' && textOfContent(r.message && r.message.content).includes(frag)); return !!found; }, { message: `会话记录里应有含「${frag}」的用户提问`, timeout: 30_000 }).toBe(true);
  return found.uuid;
}
export const userCards = (page) => page.locator('[data-cgui="message-list"] [data-cgui="message-user"]');
export const cardCount = (page, frag) => userCards(page).filter({ hasText: frag }).count();
export const MENU = { msgOnly: /仅回退消息/, both: /回退消息和文件/, edit: /编辑后重发/, filesOnly: /只还原文件/ };
/** 对含 frag 的最后一条用户消息:悬停 →「回滚 / 重新编辑」→ 点菜单项(整组重试)。 */
export async function pickMenu(page, frag, item) {
  const card = userCards(page).filter({ hasText: frag }).last();
  await expect(card, `应有含「${frag}」的用户消息卡`).toBeVisible({ timeout: 15_000 });
  const t0 = Date.now(); let err = '';
  while (Date.now() - t0 < 12_000) {
    try {
      await card.hover({ timeout: 1_500 });
      await card.getByTitle('回滚 / 重新编辑').click({ timeout: 1_500 });
      await page.getByRole('button', { name: item }).and(page.locator('button')).first().click({ timeout: 1_500 });
      return;
    } catch (e) { err = String(e && e.message ? e.message : e).split('\n')[0]; await page.waitForTimeout(150); }
  }
  throw new Error(`没点到菜单项 ${item}:${err}`);
}
export const dialog = (page) => page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').last();
export async function waitDialog(page, what, timeout = 20_000) {
  const d = dialog(page);
  await expect(d, `${what}:应弹出确认框`).toBeVisible({ timeout });
  return d;
}
export const clickBtn = (d, name) => d.getByRole('button', { name, exact: true }).click({ timeout: 8_000 });
export const hasChatPost = (reqs) => reqs.filter((r) => r.method === 'POST' && /\/api\/chat$/.test(r.path));
/** 记录页面发出的请求(方法 + 路径)。 */
export function trackRequests(page) {
  const list = [];
  page.on('request', (r) => { try { const u = new URL(r.url()); list.push({ method: r.method(), path: u.pathname, body: r.postData() || '' }); } catch { /* */ } });
  return list;
}
// ---------- 旧影子快照与原生备份目录 ----------
export const legacyDir = (sid) => path.join(claudeDir(), 'gui', 'checkpoints', sid);
export function seedLegacy(sid, bytes = 2048) {
  const d = legacyDir(sid);
  fs.mkdirSync(path.join(d, 'objects'), { recursive: true });
  fs.writeFileSync(path.join(d, 'objects', 'blob'), 'x'.repeat(bytes));
  return d;
}
export const listDir = (d) => { try { return fs.readdirSync(d).sort(); } catch { return null; } };

// ---------- 假模型脚本、标准场景 ----------
import { composer } from '../../r225-native-perm/helpers/ui.mjs';
import { mockDir } from '../../r225-native-perm/helpers/fixtures.mjs';
export { composer };
const ctlFile = () => path.join(mockDir(), 'ctl.json');
const readCtl = () => { try { return JSON.parse(fs.readFileSync(ctlFile(), 'utf8')); } catch { return {}; } };
/** 删掉某一轮的假模型脚本:之后再收到含该标记的提问(例如回退后的自动重发)时,模型只回文字、不再动文件。 */
export function clearScript(mark) {
  const ctl = readCtl();
  if (ctl.scripts) delete ctl.scripts[mark];
  fs.writeFileSync(ctlFile(), JSON.stringify(ctl));
}
/** 自定义提问文字的一轮(startTurn 的提问文字固定,这里可以任意):文字里必须含 mark。 */
export async function turnWithText(page, w, steps, textOf) {
  const mark = uniq('R228M');
  const ctl = readCtl();
  ctl.scripts = { ...(ctl.scripts || {}), [mark]: steps };
  fs.mkdirSync(mockDir(), { recursive: true });
  fs.writeFileSync(ctlFile(), JSON.stringify(ctl));
  const text = textOf(mark);
  await sendPrompt(page, text);
  await settle(page, w, steps.length);
  return { mark, text, uuid: await userUuidOf(w, mark), steps };
}
export const edit = (file, from, to) => ({ name: 'Edit', input: { file_path: file, old_string: from, new_string: to } });
export const read = (file) => ({ name: 'Read', input: { file_path: file } });
/** 改已有文件:命令行要求先读后改,所以是 Read + Edit 两步。 */
export const rEdit = (file, from, to) => [read(file), edit(file, from, to)];
export const write = (file, content) => ({ name: 'Write', input: { file_path: file, content } });
export const bash = (command) => ({ name: 'Bash', input: { command, description: 'r228' } });

/**
 * 标准两轮场景(会话里先有一条没有原生备份的旧提问 u0,即 seedSession 落的那条):
 *   T1:改 a.txt、新建 n1.txt、Bash 新建 bashnew.txt、Bash 追加 c.txt
 *   T2:新建 w2.txt、改 d.txt
 * 把文件回到 T1 之前,清单应是 a.txt、n1.txt、w2.txt、d.txt 四个(Bash 动的两个不在内)。
 */
export async function twoTurns(page, name, { extraFiles = {}, git = false } = {}) {
  const w = await mk(page, name, { files: { 'a.txt': 'orig-a\n', 'c.txt': 'orig-c\n', 'd.txt': 'orig-d\n', ...extraFiles }, git });
  const t1 = await turn(page, w, [
    ...rEdit(w.abs('a.txt'), 'orig-a', 'new-a'), write(w.abs('n1.txt'), 'new-n1\n'),
    bash('echo bash-new > bashnew.txt'), bash('echo bash-more >> c.txt'),
  ]);
  const t2 = await turn(page, w, [write(w.abs('w2.txt'), 'two\n'), ...rEdit(w.abs('d.txt'), 'orig-d', 'new-d')]);
  return { w, t1, t2 };
}
export const FOUR = ['a.txt', 'd.txt', 'n1.txt', 'w2.txt'];
/** 磁盘上这组文件的快照:不存在记 null。 */
export const disk = (w, names) => Object.fromEntries(names.map((n) => [n, fs.existsSync(w.abs(n)) ? fs.readFileSync(w.abs(n), 'utf8') : null]));
export const AFTER_TWO = { 'a.txt': 'new-a\n', 'd.txt': 'new-d\n', 'n1.txt': 'new-n1\n', 'w2.txt': 'two\n', 'bashnew.txt': 'bash-new\n', 'c.txt': 'orig-c\nbash-more\n' };
export const RESTORED = { 'a.txt': 'orig-a\n', 'd.txt': 'orig-d\n', 'n1.txt': null, 'w2.txt': null, 'bashnew.txt': 'bash-new\n', 'c.txt': 'orig-c\nbash-more\n' };
export const ALL = Object.keys(AFTER_TWO);
/** 对话框每一行(去掉空行与首尾空白)。 */
export const linesOf = async (d) => (await d.innerText()).split('\n').map((s) => s.trim()).filter(Boolean);

// ---------- 会话中途换目录(R31–R33)与「后端没有这个会话的命令行进程」 ----------
// 场景:模型先 Bash `cd sub && pwd`,再用绝对路径改启动目录里的 a.txt、子目录里的同名 sub/a.txt,再新建启动目录里的 new.txt。
// 命令行此后记录里的 cwd 变成子目录(下一轮 Bash pwd 仍是子目录);命令行备份登记里的路径以启动目录为基准。
import { fakebinDir } from '../../r225-native-perm/helpers/fixtures.mjs';
import { boot, openSession } from '../../r225-native-perm/helpers/ui.mjs';
export const SUB_FILES = { 'a.txt': 'orig-root\n', 'sub/a.txt': 'orig-sub\n' };
export const SUB_NAMES = ['a.txt', 'sub/a.txt', 'new.txt'];
export const SUB_AFTER = { 'a.txt': 'new-root\n', 'sub/a.txt': 'new-sub\n', 'new.txt': 'new-file\n' };
export const SUB_ORIG = { 'a.txt': 'orig-root\n', 'sub/a.txt': 'orig-sub\n', 'new.txt': null };
export const subSteps = (w) => [
  bash('cd sub && pwd'),
  ...rEdit(w.abs('a.txt'), 'orig-root', 'new-root'),
  ...rEdit(w.abs('sub/a.txt'), 'orig-sub', 'new-sub'),
  write(w.abs('new.txt'), 'new-file\n'),
];
/** 会话记录里的 cwd 序列(按先后,去掉没有 cwd 的行)。 */
export const cwdsOf = (w) => records(w).map((r) => r.cwd).filter(Boolean);

/** 只在磁盘上建工作区与会话(不开页面),并按 files 落文件。返回值与 mk 的字段一致(没有 t0、n)。 */
export function mkOffline(name, files) {
  const s = seedSession(`${name}-${uniq('')}`);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(s.cwd, rel)), { recursive: true });
    fs.writeFileSync(path.join(s.cwd, rel), content);
  }
  const w = { ...s };
  w.hash = encodeProjectDir(w.cwd);
  w.abs = (rel) => path.join(w.cwd, rel);
  w.jsonl = path.join(claudeDir(), 'projects', w.hash, `${w.sid}.jsonl`);
  w.historyDir = path.join(claudeDir(), 'file-history', w.sid);
  return w;
}
/** 把会话在页面里打开(会话已在磁盘上)。 */
export async function openOffline(page, w) {
  await installSeen(page);
  await boot(page);
  await openSession(page, w);
}
function registerScript(mark, steps) {
  const ctl = readCtl();
  ctl.scripts = { ...(ctl.scripts || {}), [mark]: steps };
  fs.mkdirSync(mockDir(), { recursive: true });
  fs.writeFileSync(ctlFile(), JSON.stringify(ctl));
}
/**
 * 不经后端、直接用开发包 query() 起真实命令行,续接会话 w、开启原生快照,跑完一轮(steps 为假模型要发的工具调用)后结束输入、等进程退出。
 * 这相当于会话是在终端里跑出来的:事后后端里没有这个会话的任何命令行进程。
 * 隔离:HOME / CLAUDE_CONFIG_DIR 指向套件的临时家目录;命令行经套件的 claude 垫片(模型接口只指向假接口);
 * 整个进程套在 run.sh 写好的 sandbox.sb 里(禁止出站、不许写真实的 ~/.claude 等)。缺任何一样就报错、不退而求其次。
 * 返回 { mark, text, uuid }(uuid 是这条提问在会话记录里的编号,由本函数给流式输入填入、命令行沿用)。
 */
export async function runCliTurn(w, steps) {
  const root = dataRoot();
  const sb = path.join(root, 'sandbox.sb');
  const shim = path.join(fakebinDir(), 'claude');
  if (!fs.existsSync(sb)) throw new Error(`做不到隔离:找不到套件的沙箱配置 ${sb},不直接起命令行`);
  if (!fs.existsSync(shim)) throw new Error(`做不到隔离:找不到套件的 claude 垫片 ${shim},不直接起命令行`);
  if (!fs.realpathSync(root).startsWith(fs.realpathSync(os.tmpdir()))) throw new Error(`做不到隔离:数据根不在系统临时目录下:${root}`);
  const wrapper = path.join(root, 'cli-sandboxed.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec sandbox-exec -f '${sb}' '${shim}' "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  const mark = uniq('R228M');
  registerScript(mark, steps);
  const text = `${mark} 请按约定调用工具`;
  const uuid = crypto.randomUUID();
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  let finish; const finished = new Promise((r) => { finish = r; });
  async function* input() {
    yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid, session_id: w.sid };
    await finished; // 收到本轮 result 之前不结束输入;结束后命令行自己退出
  }
  const home = homeDir();
  let errText = '';
  const q = query({ prompt: input(), options: {
    cwd: w.cwd, resume: w.sid, enableFileCheckpointing: true, permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true,
    pathToClaudeCodeExecutable: wrapper,
    env: {
      PATH: `${fakebinDir()}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claudeDir(),
      USER: process.env.USER || 'tester', LOGNAME: process.env.USER || 'tester', SHELL: '/bin/sh', LANG: 'en_US.UTF-8', TMPDIR: path.join(root, 'tmp'),
    },
    stderr: (d) => { errText += d; },
  } });
  const killer = setTimeout(() => { try { q.close(); } catch { /* */ } }, 150_000);
  let result = null;
  try {
    for await (const m of q) { if (m && m.type === 'result') { result = m; finish(); } }
  } finally { clearTimeout(killer); finish(); try { q.close(); } catch { /* */ } }
  expect(result, `直接起的命令行应跑完一轮并给出 result。stderr:${errText.slice(0, 500)}`).toBeTruthy();
  expect(result.is_error, `这一轮不应报错:${JSON.stringify(result).slice(0, 500)}`).toBe(false);
  return { mark, text, uuid };
}
