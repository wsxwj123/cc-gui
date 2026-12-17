#!/usr/bin/env node
// r218-bigturn-page-align 的夹具(全部落在本套件 .artifacts/runtime-data 与系统临时目录下,不读用户 profile)。
// 每个用例自己建一个全新工作区(系统临时目录下 r218-ws-<标记>)与一条会话(会话号 = 随机 UUID)。
// 会话记录形态照真实命令行 2.1.331:每行一条 JSON,提问行(type:user)与回复记录(type:assistant,带 message.id)沿 parentUuid 接成链。
// 「一条消息有多大」按接口约定:单条消息序列化成 JSON 后的 UTF-8 字节数(用不带 limit 的全量应答量出来,不看内部实现)。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pretrustWorkspace } from '../../pretrust.mjs';

const suiteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WORKTREE = path.resolve(suiteDir, '..', '..', '..');
export const MB = 1024 * 1024;
export function suitePath(...parts) { return path.join(suiteDir, ...parts); }
export function dataRoot() { return suitePath('.artifacts', 'runtime-data'); }
export function homeDir() { return path.join(dataRoot(), 'home'); }
export function guiConfigDir() { return path.join(homeDir(), '.claude-gui'); }
export function fakebinDir() { return suitePath('.artifacts', 'fakebin'); }
export function fakeCtlDir() { return path.join(homeDir(), 'fake-claude'); }
export function manifestPath() { return suitePath('.artifacts', 'fixture-manifest.json'); }
export function scenarioPath() { return path.join(fakeCtlDir(), 'scenario.json'); }
// 工作区放系统临时目录(物理路径)下:放工作树里或 /tmp 下,侧栏不列。
export function workspaceDir(tag) { return path.join(fs.realpathSync(os.tmpdir()), `r218-ws-${tag}`); }
export const encodeProjectDir = (cwd) => cwd.replace(/[/\\]/g, '-');
export function projectDir(tag) { return path.join(homeDir(), '.claude', 'projects', encodeProjectDir(workspaceDir(tag))); }
const USAGE = { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 5120, cache_creation_input_tokens: 340 };

export const uniqueTag = () => `${Date.now().toString(36).slice(-5)}${crypto.randomBytes(3).toString('hex')}`;
export const ISO = (sec) => new Date(Date.UTC(2026, 10, 28, 9, 0, 0) + sec * 1000).toISOString();

/** 场景文件(假命令行每轮开始时读一次)。字段见 fake-claude.mjs。 */
export function writeScenario(scenario) {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  fs.writeFileSync(scenarioPath(), `${JSON.stringify(scenario)}\n`);
}
/** 通知假命令行把该工作区当前的回合尽快正常收尾(用例收场用)。 */
export function requestAbort(workspaceName) {
  try { fs.writeFileSync(path.join(fakeCtlDir(), `abort-${workspaceName}`), `${Date.now()}\n`); } catch { /* 忽略 */ }
}

// 提问 / 回复的标记文字:Q = 提问,A = 回复;tag 只含小写字母与数字,n 是第几轮(从 0 起)。
export const qLabel = (tag, n) => `R218Q-${tag}-${n}`;
export const aLabel = (tag, n) => `R218A-${tag}-${n}`;
const LABEL_RE = /R218[QA]-[a-z0-9]+-\d+/;
/** 接口返回的一条消息 -> 它的标记文字(用户消息取 text,回复取正文开头)。认不出返回 null。 */
export function labelOf(m) {
  const text = m.type === 'user' ? String(m.text ?? '') : (Array.isArray(m.text) ? m.text.join('') : String(m.text ?? ''));
  const hit = LABEL_RE.exec(text.slice(0, 80));
  return hit ? hit[0] : null;
}
/** 一条消息序列化成 JSON 后的 UTF-8 字节数(接口约定的大小口径)。 */
export const sizeOf = (m) => Buffer.byteLength(JSON.stringify(m), 'utf8');

/**
 * 现建一个全新工作区 + 一条会话。
 * rounds:[{ replyChars?: number }]  每轮一问一答;replyChars 给了就把回复正文写成「标记 + 这么多个重复字符 x」。
 * 可选 opt.marker:写一条 summary 行(侧栏标题用)。
 * 返回 ctx:{ sid, tag, hash, workspace, workspaceName, file, file 内的第几行等 }。
 */
export function seedSession(tag, rounds, opt = {}) {
  const sid = crypto.randomUUID();
  const cwd = workspaceDir(tag);
  fs.mkdirSync(cwd, { recursive: true });
  pretrustWorkspace(homeDir(), cwd); // r249c:工作区登记为已信任,否则发送被 403 挡下
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'v0\n');
  const base = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: sid, version: '2.1.331', gitBranch: '' };
  const lines = [];
  if (opt.marker) lines.push(JSON.stringify({ type: 'summary', summary: opt.marker, leafUuid: crypto.randomUUID() }));
  let parent = null;
  let t = 0;
  rounds.forEach((r, n) => {
    const uq = crypto.randomUUID();
    lines.push(JSON.stringify({ ...base, parentUuid: parent, promptId: crypto.randomUUID(), type: 'user', message: { role: 'user', content: n === 0 && opt.marker ? `${qLabel(tag, n)} ${opt.marker}` : qLabel(tag, n) }, uuid: uq, timestamp: ISO(t += 1), permissionMode: 'default' }));
    const ua = crypto.randomUUID();
    const text = `${aLabel(tag, n)} ${r.replyChars ? 'x'.repeat(r.replyChars) : '小回复。'}`;
    lines.push(JSON.stringify({ ...base, parentUuid: uq, type: 'assistant', uuid: ua, timestamp: ISO(t += 1), requestId: `req_${ua}`,
      message: { model: 'claude-sonnet-4-6', id: `r218_hist_${ua}`, type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: USAGE } }));
    parent = ua;
  });
  const ctx = { sid, tag, workspace: cwd, workspaceName: `r218-ws-${tag}`, hash: encodeProjectDir(cwd), file: path.join(projectDir(tag), `${sid}.jsonl`) };
  fs.mkdirSync(projectDir(tag), { recursive: true });
  fs.writeFileSync(ctx.file, `${lines.join('\n')}\n`);
  return ctx;
}
/** 用例收场时删掉自己写的会话记录(大夹具省磁盘)。 */
export function dropSession(ctx) { try { fs.rmSync(ctx.file, { force: true }); } catch { /* 忽略 */ } }

/** 首启浮层的「已看过」(与被测行为无关)+ 钉成回环免密。 */
function writeOverlayState() {
  const version = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version;
  fs.mkdirSync(guiConfigDir(), { recursive: true });
  fs.writeFileSync(path.join(guiConfigDir(), 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: version })}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'network.json'), JSON.stringify({ host: '127.0.0.1' }));
}
/** PATH 上的假 claude:一个 shell 薄壳,转交给本套件 helpers/fake-claude.mjs。 */
function writeFakeClaudeShim() {
  fs.mkdirSync(fakebinDir(), { recursive: true });
  const shim = path.join(fakebinDir(), 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${path.join(suiteDir, 'helpers', 'fake-claude.mjs')}" "$@"\n`);
  fs.chmodSync(shim, 0o755);
}

export function ensureFixtures() {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  writeOverlayState();
  writeFakeClaudeShim();
  const marker = 'R218SEEDMARK';
  const seed = seedSession('seed', [{}], { marker });
  writeScenario({});
  const manifest = { dataRoot: dataRoot(), home: homeDir(), fakebin: fakebinDir(), seed: { sid: seed.sid, marker } };
  fs.mkdirSync(path.dirname(manifestPath()), { recursive: true });
  fs.writeFileSync(manifestPath(), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(ensureFixtures(), null, 2)}\n`);
}
