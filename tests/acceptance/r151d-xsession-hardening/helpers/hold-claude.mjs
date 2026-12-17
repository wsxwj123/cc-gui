#!/usr/bin/env node
// r151d:假 claude 的外壳(只属于本套件,不改一期 / 二期夹具)。原样跑一期的假 claude(r151b-xsession-p1/helpers/fake-claude.mjs),
// 只多一件事 —— 让指定会话的旧进程"推迟退出",好在新进程起来之前切档:
//   <CTL>/r151d-hold/<会话id> 存在,且 <CTL>/r151d-release/<会话id>、$R151D_RELEASE_ALL 都不存在时,
//   这个会话的交互进程被要求退出(stdin 关闭 → 假 claude 调 process.exit / SIGTERM / SIGINT / SIGHUP)后先不退,
//   等到放行文件出现(最多 120 秒)再退;信号仍按原信号退出(不改退出方式)。SIGKILL 拦不住,也不拦。
// (r225)另模拟一条真命令行的行为:「接受编辑」档原生放行工作目录内的文件编辑,不请求确认。外壳记下进程当前档位
//   (--permission-mode 为起点,每转给内层一条 set_permission_mode 控制请求就更新);当前档位是 acceptEdits、工具是
//   Edit / Write / MultiEdit / NotebookEdit、目标路径在进程工作目录之内时,内层发出的 can_use_tool 不转给宿主,由外壳回内层 allow;
//   其余 can_use_tool 照旧转给宿主。放行的记进 <CTL>/r151d-autoallow.jsonl。
// 每次被要求退出、真正退出都记进 <CTL>/r151d-exit.jsonl:{ at, t, pid, sid, ev:"exit-requested"|"exit", why, held }。
// 没有推迟时行为与假 claude 完全相同(立即退出,信号照原样)。
import '../../fake-workspace-trust.mjs'; // r249c:应答 `workspace-trust --json`(放在最前,先于本外壳的记录逻辑)
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.resolve(here, '..', '..', 'r151b-xsession-p1', 'helpers', 'fake-claude.mjs');
const CTL = process.env.CGUI_FAKE_CLAUDE_DIR || path.join(process.env.HOME || '.', 'fake-claude');
const ALL = process.env.R151D_RELEASE_ALL || '';
const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1];
  const p = argv.find((a) => a.startsWith(`${n}=`));
  return p ? p.slice(n.length + 1) : undefined;
};
const sid = argOf('--session-id') || argOf('--resume') || null;
const interactive = argv.includes('--input-format');
const holdFile = sid ? path.join(CTL, 'r151d-hold', sid) : null;
const releaseFile = sid ? path.join(CTL, 'r151d-release', sid) : null;
const held = () => Boolean(interactive && holdFile && fs.existsSync(holdFile) && !fs.existsSync(releaseFile) && !(ALL && fs.existsSync(ALL)));
const log = (o) => {
  if (!interactive || !sid) return;
  try { fs.mkdirSync(CTL, { recursive: true }); fs.appendFileSync(path.join(CTL, 'r151d-exit.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), t: Date.now(), pid: process.pid, sid, ...o })}\n`); } catch { /* 忽略 */ }
};

const realExit = process.exit.bind(process);
const finish = (how) => {
  if (how.signal) { process.removeAllListeners(how.signal); process.kill(process.pid, how.signal); return; }
  realExit(how.code);
};
let leaving = false;
function leave(how, why) {
  if (!held()) { log({ ev: 'exit', why, held: false }); finish(how); return; }
  if (leaving) { log({ ev: 'exit-requested-again', why }); return; }
  leaving = true;
  log({ ev: 'exit-requested', why, held: true });
  const t0 = Date.now();
  const tick = () => {
    if (!held() || Date.now() - t0 > 120_000) { log({ ev: 'exit', why, held: true, waitedMs: Date.now() - t0 }); finish(how); return; }
    setTimeout(tick, 40);
  };
  setTimeout(tick, 40);
}
process.exit = (code) => leave({ code: code === undefined ? 0 : code }, 'process.exit');
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => leave({ signal: s }, s));

// ---- r225:「接受编辑」档对工作目录内的文件编辑原生放行(不转给宿主) ----
if (interactive && sid) {
  const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
  let curMode = argOf('--permission-mode') || 'default';
  const realIn = process.stdin;
  const filtered = new PassThrough();
  const toHost = process.stdout.write.bind(process.stdout);
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const within = (file, dir) => {
    if (typeof file !== 'string' || !file) return false;
    const abs = path.resolve(dir, file);
    for (const [a, d] of [[abs, path.resolve(dir)], [real(abs), real(dir)]]) {
      const rel = path.relative(d, a);
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return true;
    }
    return false;
  };
  const autoAllowed = (req) => curMode === 'acceptEdits' && EDIT_TOOLS.has(req.tool_name)
    && within((req.input || {}).file_path || (req.input || {}).notebook_path, process.cwd());
  const logAuto = (o) => { try { fs.mkdirSync(CTL, { recursive: true }); fs.appendFileSync(path.join(CTL, 'r151d-autoallow.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), t: Date.now(), pid: process.pid, sid, mode: curMode, ...o })}\n`); } catch { /* 忽略 */ } };
  process.stdout.write = (chunk, ...rest) => {
    const lines = String(chunk).split('\n');
    const kept = [];
    for (const line of lines) {
      let o = null;
      try { o = line.trim() ? JSON.parse(line) : null; } catch { o = null; }
      if (o && o.type === 'control_request' && o.request && o.request.subtype === 'can_use_tool' && autoAllowed(o.request)) {
        logAuto({ tool: o.request.tool_name, tool_use_id: o.request.tool_use_id });
        if (!filtered.writableEnded) filtered.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: o.request_id, response: { behavior: 'allow', updatedInput: o.request.input || {} } } })}\n`);
        continue;
      }
      kept.push(line);
    }
    const text = kept.join('\n');
    if (!text.replace(/\n/g, '')) return true;
    return toHost(text, ...rest);
  };
  const rl = readline.createInterface({ input: realIn, crlfDelay: Infinity });
  rl.on('line', (line) => {
    let msg = null;
    try { msg = JSON.parse(line); } catch { msg = null; }
    if (msg && msg.type === 'control_request' && msg.request && msg.request.subtype === 'set_permission_mode' && typeof msg.request.mode === 'string') curMode = msg.request.mode;
    if (!filtered.writableEnded) filtered.write(`${line}\n`);
  });
  rl.on('close', () => filtered.end());
  Object.defineProperty(process, 'stdin', { configurable: true, enumerable: true, get: () => filtered });
}

await import(pathToFileURL(FAKE).href);
