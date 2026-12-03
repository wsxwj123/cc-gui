// 自检公用:以子进程起假命令行,经标准输入输出对话;家目录与工作区都建在系统临时目录的物理路径下;事件与会话记录归一化成可逐行比对的文本。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const FAKE = process.env.R223_FAKE || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../helpers/fake-claude.mjs');
export const TMP_REAL = fs.realpathSync(os.tmpdir());
export const ROOT = path.join(TMP_REAL, `r223-fakecli-${crypto.randomBytes(4).toString('hex')}`);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const MODEL0 = 'claude-opus-5-5';

export function cleanupRoot() {
  if (process.env.R223_KEEP === '1') { console.log(`(保留目录 ${ROOT})`); return; }
  if (ROOT.startsWith(path.join(TMP_REAL, 'r223-fakecli-'))) fs.rmSync(ROOT, { recursive: true, force: true }); // 只删本脚本自己建的目录
}

export class Cli {
  /** name:场景名(子目录);extraEnv:额外环境变量;scenario:写进 scenario.json 的内容;holderless:true 时由调用方自己起进程(E14 / E17b)。 */
  constructor(name, { extraEnv = {}, scenario = null, args = [], noSpawn = false } = {}) {
    this.name = name;
    this.dir = path.join(ROOT, name);
    this.home = path.join(this.dir, 'home');
    this.ctl = path.join(this.dir, 'ctl');
    this.ws = path.join(this.dir, 'ws');
    for (const d of [this.home, this.ctl, this.ws]) fs.mkdirSync(d, { recursive: true });
    this.ws = fs.realpathSync(this.ws);
    this.sid = crypto.randomUUID();
    this.labels = new Map();
    this.events = [];
    this.reqNames = new Map();
    this.waiters = new Map();
    this.reqSeq = 0;
    this.stderr = '';
    this.env = { PATH: process.env.PATH, HOME: this.home, CGUI_FAKE_CLAUDE_DIR: this.ctl, ...extraEnv };
    this.argv = [FAKE, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', `--session-id=${this.sid}`, ...args];
    if (scenario) fs.writeFileSync(path.join(this.ctl, 'scenario.json'), JSON.stringify(scenario));
    if (noSpawn) return;
    this.proc = spawn(process.execPath, this.argv, { cwd: this.ws, env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    this.proc.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        this.events.push(m);
        if (m.type === 'control_response' && this.waiters.has(m.response.request_id)) this.waiters.get(m.response.request_id)(m);
      }
    });
    this.proc.stderr.on('data', (d) => { this.stderr += d.toString('utf8'); });
    this.exited = new Promise((resolve) => this.proc.on('exit', (code, signal) => { this.exit = { code, signal }; resolve(this.exit); }));
  }
  /** 登记一个消息编号与标签(之后归一化时按标签显示)。 */
  mk(label) { const u = crypto.randomUUID(); this.labels.set(u, label); return u; }
  lab(u) { return u === undefined || u === null ? '-' : (this.labels.get(u) || `?${String(u).slice(0, 4)}`); }
  line(o) { this.proc.stdin.write(`${JSON.stringify(o)}\n`); }
  send(label, text, { priority } = {}) {
    const uuid = this.mk(label);
    this.line({ type: 'user', uuid, ...(priority ? { priority } : {}), message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '' });
    return uuid;
  }
  /** 重推同一个编号(E7c 类场景用)。 */
  resend(uuid, text, priority) { this.line({ type: 'user', uuid, ...(priority ? { priority } : {}), message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '' }); }
  control(desc, request) {
    const id = `req-${this.reqSeq += 1}`;
    this.reqNames.set(id, desc);
    const p = new Promise((resolve) => this.waiters.set(id, resolve));
    this.line({ type: 'control_request', request_id: id, request });
    return p;
  }
  end() { this.proc.stdin.end(); }
  async until(pred, timeoutMs = 20000) {
    const t0 = Date.now();
    while (!pred()) { if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时(${this.name})`); await sleep(10); }
  }
  count(fn) { return this.events.filter(fn).length; }
  results() { return this.count((m) => m.type === 'result'); }
  messageStarts() { return this.count((m) => m.type === 'stream_event' && m.event && m.event.type === 'message_start'); }
  lifecycleSeen(label, state) { return this.events.some((m) => m.type === 'command_lifecycle' && this.lab(m.command_uuid) === label && m.state === state); }

  /** 标准输出事件 → 归一化文本行。 */
  summaryLines() {
    const L = (u) => this.lab(u);
    const rows = [];
    for (const m of this.events) {
      if (m.type === 'command_lifecycle') rows.push(`lifecycle ${L(m.command_uuid)} ${m.state}`);
      else if (m.type === 'system' && m.subtype === 'init') rows.push(`init model=${m.model} perm=${m.permissionMode}`);
      else if (m.type === 'system' && m.subtype === 'status') rows.push(m.status === 'requesting' ? `status requesting [${m.user_message_uuids.map(L).join(',')}]` : `status permissionMode=${m.permissionMode}`);
      else if (m.type === 'stream_event' && m.event.type === 'message_start') rows.push(`message_start model=${m.event.message.model}`);
      else if (m.type === 'assistant') rows.push(`assistant [${m.message.content.map((b) => b.type).join(',')}] model=${m.message.model}`);
      else if (m.type === 'user') {
        const c = m.message.content;
        if (m.isReplay) rows.push('user replay');
        else if (Array.isArray(c) && c[0] && c[0].type === 'tool_result') rows.push('user tool_result');
        else if (Array.isArray(c) && c[0] && c[0].text === '[Request interrupted by user]') rows.push('user interrupted');
        else rows.push('user ?');
      } else if (m.type === 'result') rows.push(`result ${m.subtype} turns=${m.num_turns} is_error=${m.is_error}`);
      else if (m.type === 'control_response') {
        let s = JSON.stringify(m.response.response);
        for (const [u, l] of this.labels) s = s.split(u).join(l);
        rows.push(`ctl ${this.reqNames.get(m.response.request_id)} => ${s}`);
      }
    }
    return rows;
  }
  transcriptPath() { return path.join(this.home, '.claude', 'projects', this.ws.replace(/[^a-zA-Z0-9]/g, '-'), `${this.sid}.jsonl`); }
  /** 会话记录 → 归一化文本行(编号换标签、时间戳与随机编号略去)。 */
  transcriptLines() {
    let raw = '';
    try { raw = fs.readFileSync(this.transcriptPath(), 'utf8'); } catch { return ['(没有会话记录文件)']; }
    const kinds = { assistant: 'asst', user: 'u', attachment: 'att' };
    const cnt = {};
    const own = new Map();
    const L = (u) => (u === undefined || u === null ? '-' : (this.labels.get(u) || own.get(u) || `?${String(u).slice(0, 4)}`));
    const name = (r) => { if (!r.uuid || this.labels.has(r.uuid)) return; const k = kinds[r.type] || 'x'; cnt[k] = (cnt[k] || 0) + 1; own.set(r.uuid, `${k}${cnt[k]}`); };
    const show = (c) => (typeof c === 'string' ? JSON.stringify(c) : `[${c.map((b) => (b.type === 'text' ? `text:${b.text}` : b.type)).join('|')}]`);
    const rows = [];
    for (const l of raw.split('\n')) {
      if (!l.trim()) continue;
      const r = JSON.parse(l);
      name(r);
      if (r.type === 'queue-operation') rows.push(`q/${r.operation}${r.content !== undefined ? ` content=${JSON.stringify(r.content)}` : ''}${r.reason ? ` reason=${r.reason}` : ''}${r.commandUuid ? ` cmd=${L(r.commandUuid)}` : ''}${r.deliveryId ? ' delivery=yes' : ''}`);
      else if (r.type === 'user') rows.push(`user ${L(r.uuid)} parent=${L(r.parentUuid)} content=${show(r.message.content)}${r.mergedSendUuids ? ` merged=[${r.mergedSendUuids.map(L).join(',')}]` : ''}${r.rowSource === 'harness' ? ' harness' : ''}${r.isMeta ? ' meta' : ''}${r.permissionMode ? ` perm=${r.permissionMode}` : ''}`);
      else if (r.type === 'assistant') rows.push(`assistant ${L(r.uuid)} parent=${L(r.parentUuid)} model=${r.message.model} [${r.message.content.map((b) => b.type).join(',')}] effort=${r.fakeEffort}`);
      else if (r.type === 'attachment') rows.push(`attachment/${r.attachment.type} ${L(r.uuid)} parent=${L(r.parentUuid)} prompt=${JSON.stringify(r.attachment.prompt)} src=${L(r.attachment.source_uuid)}`);
      else rows.push(r.type === 'system' ? `system/${r.subtype}` : r.type);
    }
    return rows;
  }
}

/** 逐行比对:返回差异说明(空数组 = 一致)。 */
export function diffLines(expected, actual) {
  const diffs = [];
  const n = Math.max(expected.length, actual.length);
  for (let i = 0; i < n; i += 1) {
    if (expected[i] !== actual[i]) diffs.push(`  第 ${i + 1} 行\n    期望: ${expected[i] === undefined ? '(无)' : expected[i]}\n    实际: ${actual[i] === undefined ? '(无)' : actual[i]}`);
  }
  return diffs;
}
